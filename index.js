const { reportOperationalError } = require('./utils/operationalErrors');
const express = require('express');
const cors = require('cors');
require('dotenv').config();
const requestContext = require('./middleware/requestContext');
const normalizeErrors = require('./middleware/normalizeErrors');
const apiVersion = require('./middleware/apiVersion');
const { notFound, errorHandler } = require('./middleware/errors');

// Imports from refactoring
const supabase = require('./config/supabase');
const { logEvent } = require('./utils/helpers');

const adminRouter = require('./routes/admin'); // <--- Add this
const notificationsRouter = require('./routes/notifications');
const { router: contentPacksRouter, dispatchDuePublicationNotifications } = require('./routes/contentPacks');
const newsletterRouter = require('./routes/newsletter');
const { Resend } = require('resend');

// Initialize Stripe (needed for webhooks)
const stripe = process.env.STRIPE_SECRET_KEY ? require('stripe')(process.env.STRIPE_SECRET_KEY) : null;
const stripeLayperson = process.env.STRIPE_SECRET_KEY_LAYPERSON ? require('stripe')(process.env.STRIPE_SECRET_KEY_LAYPERSON) : null;

const app = express();
app.use(requestContext);
app.use((req, res, next) => {
    res.on('finish', () => {
        if (res.statusCode < 500) return;
        const route = req.route?.path;
        const operation = typeof route === 'string' ? route : 'unmatched';
        void reportOperationalError(req.method + ' ' + operation, { code: 'HTTP_SERVER_ERROR', status: res.statusCode }, { requestId: req.requestId });
    });
    next();
});
app.use(normalizeErrors);
app.use(apiVersion);

// --- SECURE CORS CONFIGURATION ---
const allowedOrigins = [
    'https://sanctuaryapp.us',
    'https://www.sanctuaryapp.us',
    'https://beta.sanctuaryapp.us',
    'https://staging.sanctuaryapp.us',
    'https://clergy.sanctuaryapp.us',
    'https://studio.sanctuaryapp.us',
    'https://admin.sanctuaryapp.us',
    'https://staging-clergy.sanctuaryapp.us',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:3010',
    'http://127.0.0.1:3010',
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'https://sanctuarynews.org',
    'https://www.sanctuarynews.org'
];

const corsOptions = {
    origin: function (origin, callback) {
        // Allow requests with no origin (like mobile apps, curl, server-to-server)
        if (!origin) return callback(null, true);

        if (allowedOrigins.includes(origin)) {
            return callback(null, true);
        }

        console.warn(`Blocked CORS request from: ${origin}`);
        return callback(new Error('Not allowed by CORS'));
    },
    credentials: true, // Allow cookies/auth headers
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'If-None-Match', 'Idempotency-Key', 'x-user-id', 'x-congregation-id', 'x-membership-id']
};

app.use(cors(corsOptions));


// Stripe Webhook Endpoint
app.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
    if (!stripe) return res.status(503).json({ error: { code: 'INTEGRATION_UNAVAILABLE', message: 'Stripe is not configured.', requestId: req.requestId } });
    const sig = req.headers['stripe-signature'];
    let event;
    try {
        event = stripe.webhooks.constructEvent(
            req.body,
            sig,
            process.env.STRIPE_WEBHOOK_SECRET
        );
    } catch (err) {
        console.error(`Webhook signature verification failed: ${err.message}`);
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    // Handle the event
    const session = event.data.object;

    const userId = session.client_reference_id; // Ensure this is passed during checkout creation
    //get email address for user from auth user table. Then cross reference whitelist table to see if user is whitelisted. If whitelisted
    //bypass subscription handling, set user tier to pro directly.
    const { data: authUser, error: authError } = await supabase
        .from('auth.users')
        .select('email')
        .eq('id', userId)
        .single();
    if (authError) {
        console.error('Error fetching auth user:', authError);
        // return res.status(500).json({ error: 'Failed to fetch user.' }); // Don't fail webhook for this
    }
    // Check if user is whitelisted
    if (authUser) {
        const { data: whitelistEntry, error: whitelistError } = await supabase
            .from('whitelist')
            .select('*')
            .eq('email', authUser.email)
            .single();

        if (whitelistEntry) {
            // User is whitelisted, ensure their tier is set to pro
            await supabase
                .from('user_profiles')
                .upsert({ user_id: userId, tier: 'pro' })
                .eq('user_id', userId);
            console.log(`Whitelisted user ${userId} set to pro tier.`);
            return res.json({ received: true });
        }
    }

    try {
        if (event.type === 'checkout.session.completed') {
            const subscription = await stripe.subscriptions.retrieve(session.subscription);
            const userId = session.client_reference_id; // Ensure this is passed during checkout creation

            // 1. Create Subscription Record
            await supabase.from('subscriptions').insert({
                id: subscription.id,
                user_id: userId,
                status: subscription.status,
                price_id: subscription.items.data[0].price.id,
                cancel_at_period_end: subscription.cancel_at_period_end,
            });

            // 2. Update Profile Tier
            // Note: Your app uses 'user_profiles'. Ensure this matches your DB.
            await supabase
                .from('user_profiles')
                .update({ tier: 'pro' }) // Ensure you have a 'tier' column
                .eq('user_id', userId);

            console.log(`User ${userId} upgraded to pro.`);
        }

        if (event.type === 'customer.subscription.updated') {
            const subscription = event.data.object;
            // Stripe doesn't always send client_reference_id on updates, 
            // so we might need to look up the user by subscription ID if userId is missing.

            // Upsert ensures we update if exists, insert if not (though usually it exists)
            const { error } = await supabase.from('subscriptions').upsert({
                id: subscription.id,
                status: subscription.status,
                cancel_at_period_end: subscription.cancel_at_period_end,
                // We might not have user_id easily here if it's not in metadata, 
                // but upserting by ID usually preserves other fields if you don't overwrite them.
                // Ideally, store user_id in Stripe metadata during checkout.
            });

            if (error) console.error('Error updating subscription:', error);

            // Handle Downgrades/Cancellations
            if (['canceled', 'unpaid', 'past_due'].includes(subscription.status)) {
                // Find the user associated with this subscription
                const { data: subData } = await supabase
                    .from('subscriptions')
                    .select('user_id')
                    .eq('id', subscription.id)
                    .single();

                if (subData && subData.user_id) {
                    await supabase
                        .from('user_profiles')
                        .update({ tier: 'free' })
                        .eq('user_id', subData.user_id);
                    console.log(`User ${subData.user_id} downgraded due to status: ${subscription.status}`);
                }
            }
        }

        if (event.type === 'customer.subscription.deleted') {
            const subscription = event.data.object;

            await supabase
                .from('subscriptions')
                .update({ status: 'canceled' })
                .eq('id', subscription.id);

            const { data: subData } = await supabase
                .from('subscriptions')
                .select('user_id')
                .eq('id', subscription.id)
                .single();

            if (subData && subData.user_id) {
                await supabase
                    .from('user_profiles')
                    .update({ tier: 'free' })
                    .eq('user_id', subData.user_id);
            }
        }
    } catch (err) {
        console.error('Error processing webhook event:', err);
        // Return 200 anyway so Stripe doesn't keep retrying if it's a logic error on our end
        return res.json({ received: true });
    }

    // Return a 200 response to acknowledge receipt of the event
    res.json({ received: true });
});


// --- NEW: Layperson Webhook Endpoint ---
// Handles subscriptions for the Layperson App (writing to 'subscription_tier')
app.post('/webhook-layperson', express.raw({ type: 'application/json' }), async (req, res) => {
    if (!stripeLayperson) return res.status(503).json({ error: { code: 'INTEGRATION_UNAVAILABLE', message: 'Stripe is not configured.', requestId: req.requestId } });
    const sig = req.headers['stripe-signature'];
    let event;

    try {
        // USE THE NEW SECRET SPECIFIC TO THIS ENDPOINT
        event = stripeLayperson.webhooks.constructEvent(
            req.body,
            sig,
            process.env.STRIPE_WEBHOOK_SECRET_LAYPERSON
        );
    } catch (err) {
        console.error(`Layperson Webhook signature verification failed: ${err.message}`);
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    const session = event.data.object;

    // Optional: Whitelist Check for Layperson (if you want to keep this feature)
    if (session.client_reference_id) {
        const userId = session.client_reference_id;
        const { data: authUser } = await supabase.from('auth.users').select('email').eq('id', userId).single();
        if (authUser) {
            const { data: whitelistEntry } = await supabase.from('whitelist').select('*').eq('email', authUser.email).single();
            if (whitelistEntry) {
                await supabase.from('user_profiles').upsert({
                    user_id: userId,
                    subscription_tier: 'pro' // Writing to NEW column
                });
                console.log(`Whitelisted Layperson user ${userId} set to pro.`);
                return res.json({ received: true });
            }
        }
    }

    try {
        // 1. Checkout Completed
        if (event.type === 'checkout.session.completed') {
            const subscription = await stripeLayperson.subscriptions.retrieve(session.subscription);
            const userId = session.client_reference_id;
            console.log('Processing Layperson checkout.session.completed for user:', userId);
            // Log to shared subscriptions table (optional, but good for history)
            await supabase.from('subscriptions').insert({
                id: subscription.id,
                user_id: userId,
                status: subscription.status,
                price_id: subscription.items.data[0].price.id,
                cancel_at_period_end: subscription.cancel_at_period_end,
                // You might want to add a 'type': 'layperson' column to this table later if you share it
            });
            console.log('Inserted subscription record for Layperson user:', userId);
            // UPDATE PROFILE: Write to 'subscription_tier'
            await supabase
                .from('user_profiles')
                .update({
                    subscription_tier: 'pro',
                    stripe_customer_id: session.customer,
                    stripe_subscription_id: subscription.id
                })
                .eq('user_id', userId);

            console.log(`Layperson User ${userId} upgraded to pro.`);
        }

        // 2. Subscription Updated (Renewals, Cancellations, Payment Failures)
        if (event.type === 'customer.subscription.updated') {
            const subscription = event.data.object;

            // Sync subscriptions table
            await supabase.from('subscriptions').upsert({
                id: subscription.id,
                status: subscription.status,
                cancel_at_period_end: subscription.cancel_at_period_end,
            });

            // Logic: 'active' or 'trialing' = PRO. Everything else = FREE.
            const shouldBePro = ['active', 'trialing'].includes(subscription.status);
            const newTier = shouldBePro ? 'pro' : 'free';

            // Find user by subscription ID (since client_reference_id isn't always in update events)
            const { data: subData } = await supabase
                .from('subscriptions')
                .select('user_id')
                .eq('id', subscription.id)
                .single();

            if (subData && subData.user_id) {
                await supabase
                    .from('user_profiles')
                    .update({ subscription_tier: newTier }) // Writing to NEW column
                    .eq('user_id', subData.user_id);

                console.log(`Layperson User ${subData.user_id} subscription updated to: ${newTier}`);
            }
        }

        // 3. Subscription Deleted (Immediate Cancellation)
        if (event.type === 'customer.subscription.deleted') {
            const subscription = event.data.object;

            await supabase
                .from('subscriptions')
                .update({ status: 'canceled' })
                .eq('id', subscription.id);

            const { data: subData } = await supabase
                .from('subscriptions')
                .select('user_id')
                .eq('id', subscription.id)
                .single();

            if (subData && subData.user_id) {
                await supabase
                    .from('user_profiles')
                    .update({ subscription_tier: 'free' }) // Reset to free
                    .eq('user_id', subData.user_id);

                console.log(`Layperson User ${subData.user_id} downgraded to free (Subscription deleted)`);
            }
        }
    } catch (err) {
        console.error('Error processing Layperson webhook:', err);
        return res.json({ received: true });
    }

    res.json({ received: true });
});

app.post('/webhooks/resend', express.raw({ type: 'application/json' }), async (req, res) => {
    try {
        if (!process.env.RESEND_API_KEY || !process.env.RESEND_WEBHOOK_SECRET) return res.status(503).json({ error: 'Resend webhook is not configured.' });
        const resend = new Resend(process.env.RESEND_API_KEY);
        const event = resend.webhooks.verify({
            payload: req.body.toString('utf8'),
            headers: {
                id: req.headers['svix-id'],
                timestamp: req.headers['svix-timestamp'],
                signature: req.headers['svix-signature'],
            },
            webhookSecret: process.env.RESEND_WEBHOOK_SECRET,
        });
        const statusByEvent = { 'email.bounced': 'bounced', 'email.complained': 'complained', 'email.suppressed': 'suppressed' };
        const subscriberStatus = statusByEvent[event.type];
        const recipients = Array.isArray(event.data?.to) ? event.data.to.map((email) => String(email).toLowerCase()) : [];
        if (subscriberStatus && recipients.length) {
            await supabase.from('newsletter_subscribers').update({ status: subscriberStatus, updated_at: new Date().toISOString() }).in('email', recipients);
        }
        if (event.data?.email_id) {
            const deliveryStatus = event.type.replace('email.', '');
            await supabase.from('newsletter_deliveries').update({ status: deliveryStatus, updated_at: new Date().toISOString(), error_message: event.data?.bounce?.message || event.data?.failed?.reason || event.data?.suppressed?.message || null }).eq('resend_email_id', event.data.email_id);
        }
        return res.json({ received: true });
    } catch (error) {
        console.error('Invalid Resend webhook:', error);
        return res.status(400).json({ error: 'Invalid webhook signature.' });
    }
});

app.use(express.json());

// Logging middleware
app.use(async (req, res, next) => {
    const start = Date.now();
    const userId = req.headers['x-user-id'] || null;

    res.on('finish', () => {
        const duration = Date.now() - start;
        const level = res.statusCode >= 400 ? 'error' : 'info';

        logEvent(
            level,
            'backend',
            userId,
            'http_request',
            `${req.method} ${req.originalUrl} - ${res.statusCode}`,
            { ip: req.ip },
            duration // <--- Pass duration here
        );
    });

    next();
});

// Import Routes
const devotionalsRouter = require('./routes/devotionals');
const { createReaderFeedbackRouter } = require('./routes/readerFeedback');
const sermonsRouter = require('./routes/sermons');
const bibleStudiesRouter = require('./routes/bibleStudies');
const studyDeliveriesRouter = require('./routes/studyDeliveries');
const prayersRouter = require('./routes/prayers');
const adviceRouter = require('./routes/advice');
const newsRouter = require('./routes/news');
const userRouter = require('./routes/user');
const communityRouter = require('./routes/community');
const videoRoutes = require('./routes/videos');
const musicRoutes = require('./routes/music');
const transcribeRouter = require('./routes/transcribe'); // [!code ++]
const aiRouter = require('./routes/ai');
const analysisRouter = require('./routes/analysis'); // [!code ++]
const congregationsRouter = require('./routes/congregations'); // <--- Add this
const messagesRouter = require('./routes/messages'); // <--- Add this
const crmRouter = require('./routes/crm');
const demoAdminRouter = require('./routes/demoAdmin');
const cronRouter = require('./routes/cron');
const eventsRouter = require('./routes/events');
const stripeRouter = require('./routes/stripe');
const kioskRouter = require('./routes/kiosk');
const volunteersRouter = require('./routes/volunteers');
const webhooksRouter = require('./routes/webhooks');
const exportsRouter = require('./routes/exports');
const recoveryRouter = require('./routes/recovery');
const authorizationRouter = require('./routes/authorization');
const staffRouter = require('./routes/staff');
const careRouter = require('./routes/care');
const givingRouter = require('./routes/giving');
const newsEditorialRouter = require('./routes/newsEditorial');
const { router: discoveriesRouter, adminRouter: discoveryAdminRouter } = require('./routes/discoveries');

// Use Routes
app.use('/admin', adminRouter);
app.use('/api/v1/discoveries', discoveriesRouter);
app.use('/admin/discoveries', discoveryAdminRouter);
app.use('/', devotionalsRouter);
app.use('/', sermonsRouter);
app.use('/', bibleStudiesRouter);
app.use('/api', studyDeliveriesRouter);
app.use('/', prayersRouter);
app.use('/', adviceRouter);
app.use('/', newsRouter);
app.use('/', newsletterRouter);
app.use('/', userRouter);
app.use('/', communityRouter);
app.use('/', videoRoutes);
app.use('/api/music', musicRoutes);
app.use('/api', transcribeRouter);
app.use('/api/ai', aiRouter);
app.use('/', analysisRouter);
app.use('/api/congregations', congregationsRouter);
app.use('/messages', messagesRouter);
app.use('/api/crm', crmRouter);
app.use('/api/admin', demoAdminRouter);
app.use('/api/cron', cronRouter);
app.use('/api/notifications', notificationsRouter);
app.use('/api', contentPacksRouter);
app.use('/events', eventsRouter);
app.use('/stripe', stripeRouter);
app.use('/kiosk', kioskRouter);
app.use('/volunteers', volunteersRouter);
app.use('/webhooks', webhooksRouter);
app.use('/api/exports', exportsRouter);
app.use('/api/recovery', recoveryRouter);
app.use('/api/authorization', authorizationRouter);
app.use('/api/staff', staffRouter);
app.use('/api/care', careRouter);
app.use('/api/giving', givingRouter);
app.use('/admin/news', newsEditorialRouter);

// Stable public aliases. Legacy paths remain available while client migration
// telemetry identifies callers that still need to move.
app.use('/api/v1', devotionalsRouter);
app.use('/api/v1/content-feedback', createReaderFeedbackRouter({db:supabase,authenticateUser:require('./middleware/auth')}));
app.use('/api/v1', sermonsRouter);
app.use('/api/v1', bibleStudiesRouter);
app.use('/api/v1', studyDeliveriesRouter);
app.use('/api/v1', prayersRouter);
app.use('/api/v1', adviceRouter);
app.use('/api/v1', newsRouter);
app.use('/api/v1', newsletterRouter);
app.use('/api/v1', userRouter);
app.use('/api/v1', communityRouter);
app.use('/api/v1', videoRoutes);
app.use('/api/v1/music', musicRoutes);
app.use('/api/v1', transcribeRouter);
app.use('/api/v1/ai', aiRouter);
app.use('/api/v1', analysisRouter);
app.use('/api/v1/congregations', congregationsRouter);
app.use('/api/v1/messages', messagesRouter);
app.use('/api/v1/crm', crmRouter);
app.use('/api/v1/events', eventsRouter);
app.use('/api/v1/stripe', stripeRouter);
app.use('/api/v1/kiosk', kioskRouter);
app.use('/api/v1/volunteers', volunteersRouter);
app.use('/api/v1/exports', exportsRouter);
app.use('/api/v1/recovery', recoveryRouter);
app.use('/api/v1/authorization', authorizationRouter);
app.use('/api/v1/staff', staffRouter);
app.use('/api/v1/care', careRouter);
app.use('/api/v1/giving', givingRouter);
app.use('/api/v1/admin/news', newsEditorialRouter);
app.use('/api/v1/notifications', notificationsRouter);
app.use('/api/v1', contentPacksRouter);

app.get('/health', (_req, res) => res.json({ status: 'ok' }));
app.get('/ready', (_req, res) => res.json({ status: 'ready', integrations: { stripe: Boolean(process.env.STRIPE_SECRET_KEY) } }));

app.use(notFound);
app.use(errorHandler);

const PORT = process.env.PORT || 3001;
if (require.main === module) {
    app.listen(PORT, () => console.log(`Backend server running on port ${PORT}`));
    const dispatchChurchContent = () => dispatchDuePublicationNotifications(new Date())
        .catch(error => reportOperationalError('church_content_dispatch', error));
    setTimeout(dispatchChurchContent, 10000).unref();
    setInterval(dispatchChurchContent, 60000).unref();
}

module.exports = app;
