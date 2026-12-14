const { chatCompletion } = require('../utils/modelRegistry');
const express = require('express');
const router = express.Router();
const supabase = require('../config/supabase');
const openai = require('../config/openai');
const authenticateUser = require('../middleware/auth');
const ownAccount = require('../middleware/ownAccount');
const optionalAuth = require('../middleware/optionalAuth');
const { logEvent } = require('../utils/helpers');
const { getRenderedPrompt } = require('../prompts');
const multer = require('multer');
const path = require('path');
require('dotenv').config();

const stripeLayperson = process.env.STRIPE_SECRET_KEY_LAYPERSON ? require('stripe')(process.env.STRIPE_SECRET_KEY_LAYPERSON) : null;
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        if (!file.mimetype?.startsWith('image/')) {
            cb(new Error('Avatar must be an image file.'));
            return;
        }
        cb(null, true);
    },
});

const PROFILE_UPDATE_FIELDS = [
    'first_name',
    'last_name',
    'sermon_preferences',
    'user_preferences',
];
const PERSONAL_GROWTH_PURPOSE = 'Private self-directed ministry growth and wellbeing reflection';
const personalGrowthSchemaUnavailable = (error) => ['42P01', 'PGRST204', 'PGRST205'].includes(error?.code);
const normalizeGrowthAreas = (value) => Array.isArray(value)
    ? [...new Set(value.map((item) => String(item).trim()).filter(Boolean))].slice(0, 25)
    : [];

async function readPersonalGrowth(userId) {
    const { data, error } = await supabase.from('personal_growth_profiles').select('*').eq('user_id', userId).maybeSingle();
    if (!error) return { data, storage: 'separated' };
    if (!personalGrowthSchemaUnavailable(error)) throw error;
    const legacy = await supabase.from('user_profiles').select('user_preferences').eq('user_id', userId).maybeSingle();
    if (legacy.error) throw legacy.error;
    return {
        data: {
            user_id: userId,
            focus_areas: normalizeGrowthAreas(legacy.data?.user_preferences?.focusAreas),
            improvement_areas: normalizeGrowthAreas(legacy.data?.user_preferences?.improvementAreas),
            purpose: PERSONAL_GROWTH_PURPOSE,
            visibility: 'self',
            retention_until: null,
        },
        storage: 'legacy_read_only',
    };
}

function pickProfileUpdateFields(body) {
    return PROFILE_UPDATE_FIELDS.reduce((acc, field) => {
        if (Object.prototype.hasOwnProperty.call(body, field)) {
            acc[field] = body[field];
        }
        return acc;
    }, {});
}

async function ensureAvatarBucket() {
    const bucketName = 'clergy-profile-avatars';
    const { data } = await supabase.storage.getBucket(bucketName);
    if (data) return bucketName;

    const { error } = await supabase.storage.createBucket(bucketName, {
        public: true,
        fileSizeLimit: 5 * 1024 * 1024,
        allowedMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    });

    if (error && !/already exists/i.test(error.message)) {
        throw error;
    }

    return bucketName;
}

async function persistAvatarUrl(userId, avatarUrl) {
    const { data: existingProfile } = await supabase
        .from('user_profiles')
        .select('user_preferences')
        .eq('user_id', userId)
        .single();

    const currentPreferences = existingProfile?.user_preferences || {};
    const { error: preferenceError } = await supabase
        .from('user_profiles')
        .upsert({
            user_id: userId,
            user_preferences: {
                ...currentPreferences,
                avatar_url: avatarUrl,
            },
        });

    if (preferenceError) {
        throw preferenceError;
    }

    const { error: avatarColumnError } = await supabase
        .from('user_profiles')
        .update({ avatar_url: avatarUrl })
        .eq('user_id', userId);

    if (avatarColumnError && avatarColumnError.code !== '42703' && avatarColumnError.code !== 'PGRST204') {
        throw avatarColumnError;
    }
}

router.get('/app-options', authenticateUser, async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('app_options')
            .select('*')
            .order('created_at', { ascending: false })
        if (error) {
            console.error('Error fetching app option:', error);
            return res.status(500).json({ error: 'Failed to fetch app options.' });
        }
        res.json(data);
    } catch (error) {
        console.error('Unhandled error in /app-options:', error);
        res.status(500).json({ error: 'An unexpected error occurred.' });
    }
});

// Get user_profile by userId
router.get('/user-profile/:userId', authenticateUser, ownAccount, async (req, res) => {
    const { userId } = req.params;
    if (req.user.id !== userId) {
        return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'You can only access your own profile.', requestId: req.requestId } });
    }
    const { data, error } = await supabase
        .from('user_profiles')
        .select('*')
        .eq('user_id', userId)
        .single();
    //get email address from auth.users table
    const authData = await supabase.auth.admin.getUserById(userId);
    const user = authData.data.user;
    // console.log('Fetched user email for whitelist check:', user);
    //check if user email is whitelisted, and update profile tielr to pro
    const { data: whitelistEntry, error: whitelistError } = await supabase
        .from('whitelist')
        .select('*')
        .eq('email', user.email)
        .single();

    if (whitelistError && whitelistError.code !== 'PGRST116') {
        console.error('Error checking whitelist:', whitelistError);
        return res.status(500).json({ error: 'Failed to check whitelist.' });
    }
    if (whitelistEntry) {
        // User is whitelisted, ensure their tier is set to pro
        const whitelistProfile = await supabase
            .from('user_profiles')
            .upsert({ user_id: userId, tier: 'pro', subscription_tier: 'pro' })
            .select('*')
            .single();
        console.log(`Whitelisted user ${userId} set to pro tier.`);
        return res.status(200).json(whitelistProfile);
    } else {
        const nonWhitelistProfile = await supabase
            .from('user_profiles')
            .select('*')
            .eq('user_id', userId)
            .single();
        return res.status(200).json(nonWhitelistProfile);
    }

    if (error) {

        console.error('Error fetching user profile:', error);
        return res.status(500).json({ error: 'Failed to fetch user profile.' });
    }
    if (!data) {
        return res.status(404).json({ error: 'User profile not found.' });
    }
    res.json(data);
});
//save or update user_profile by userId
router.post('/user-profile/:userId', authenticateUser, ownAccount, async (req, res) => {
    const { userId } = req.params;
    if (req.user.id !== userId) {
        return res.status(403).json({ error: 'You can only update your own profile.' });
    }

    const profileData = pickProfileUpdateFields(req.body);
    const avatarUrl = typeof req.body.avatar_url === 'string' ? req.body.avatar_url.trim() : '';
    if (Object.keys(profileData).length === 0 && !avatarUrl) {
        return res.status(400).json({ error: 'No supported profile fields were provided.' });
    }
    profileData.user_id = userId;

    let data = null;
    if (Object.keys(profileData).length > 1) {
        const result = await supabase
            .from('user_profiles')
            .upsert(profileData)
            .select('*')
            .single();
        if (result.error) {
            console.error('Error saving or updating user profile:', result.error);
            return res.status(500).json({ error: 'Failed to save or update user profile.' });
        }
        data = result.data;
    }

    if (avatarUrl) {
        try {
            await persistAvatarUrl(userId, avatarUrl);
        } catch (error) {
            console.error('Error saving profile avatar URL:', error);
            return res.status(500).json({ error: 'Failed to save avatar URL.' });
        }
    }

    const refreshed = await supabase
        .from('user_profiles')
        .select('*')
        .eq('user_id', userId)
        .single();

    res.json({ ...(refreshed.data || data || {}), avatar_url: avatarUrl || refreshed.data?.avatar_url || refreshed.data?.user_preferences?.avatar_url });
});

router.get('/user-profile/:userId/personal-growth', authenticateUser, ownAccount, async (req, res, next) => {
    if (req.user.id !== req.params.userId) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'You can only access your own personal-growth data.', requestId: req.requestId } });
    try {
        const result = await readPersonalGrowth(req.user.id);
        res.json({ data: result.data, storage: result.storage, purpose: PERSONAL_GROWTH_PURPOSE, visibility: 'Only you', retention: 'Retained until you delete it or the account is deleted.' });
    } catch (error) { next(error); }
});

router.put('/user-profile/:userId/personal-growth', authenticateUser, ownAccount, async (req, res, next) => {
    if (req.user.id !== req.params.userId) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'You can only update your own personal-growth data.', requestId: req.requestId } });
    const payload = {
        user_id: req.user.id,
        focus_areas: normalizeGrowthAreas(req.body?.focusAreas),
        improvement_areas: normalizeGrowthAreas(req.body?.improvementAreas),
        purpose: PERSONAL_GROWTH_PURPOSE,
        visibility: 'self',
        retention_until: req.body?.retentionUntil || null,
        updated_at: new Date().toISOString(),
    };
    try {
        const { data, error } = await supabase.from('personal_growth_profiles').upsert(payload).select('*').single();
        if (error && personalGrowthSchemaUnavailable(error)) return res.status(503).json({ error: { code: 'PERSONAL_GROWTH_MIGRATION_REQUIRED', message: 'Private personal-growth storage is not available yet. Your changes were not saved to ordinary preferences.', requestId: req.requestId } });
        if (error) throw error;
        res.json({ data });
    } catch (error) { next(error); }
});

router.get('/user-profile/:userId/personal-growth/export', authenticateUser, ownAccount, async (req, res, next) => {
    if (req.user.id !== req.params.userId) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'You can only export your own personal-growth data.', requestId: req.requestId } });
    try {
        const result = await readPersonalGrowth(req.user.id);
        res.set('content-disposition', 'attachment; filename="sanctuary-personal-growth.json"');
        res.json({ exportedAt: new Date().toISOString(), purpose: PERSONAL_GROWTH_PURPOSE, visibility: 'self', retentionUntil: result.data?.retention_until || null, focusAreas: result.data?.focus_areas || [], improvementAreas: result.data?.improvement_areas || [] });
    } catch (error) { next(error); }
});

router.delete('/user-profile/:userId/personal-growth', authenticateUser, ownAccount, async (req, res, next) => {
    if (req.user.id !== req.params.userId) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'You can only delete your own personal-growth data.', requestId: req.requestId } });
    try {
        const deletion = await supabase.from('personal_growth_profiles').delete().eq('user_id', req.user.id);
        if (deletion.error && !personalGrowthSchemaUnavailable(deletion.error)) throw deletion.error;
        const legacy = await supabase.from('user_profiles').select('user_preferences').eq('user_id', req.user.id).maybeSingle();
        if (legacy.error) throw legacy.error;
        const preferences = { ...(legacy.data?.user_preferences || {}) };
        delete preferences.focusAreas;
        delete preferences.improvementAreas;
        const update = await supabase.from('user_profiles').update({ user_preferences: preferences }).eq('user_id', req.user.id);
        if (update.error) throw update.error;
        res.status(204).end();
    } catch (error) { next(error); }
});

router.post('/user-profile/:userId/avatar', authenticateUser, ownAccount, upload.single('avatar'), async (req, res) => {
    const { userId } = req.params;
    if (req.user.id !== userId) {
        return res.status(403).json({ error: 'You can only update your own avatar.' });
    }
    if (!req.file) {
        return res.status(400).json({ error: 'Avatar file is required.' });
    }

    try {
        const bucketName = await ensureAvatarBucket();
        const extension = path.extname(req.file.originalname || '').toLowerCase() || '.jpg';
        const safeExtension = ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(extension) ? extension : '.jpg';
        const storagePath = `${userId}/${Date.now()}${safeExtension}`;

        const { error: uploadError } = await supabase.storage
            .from(bucketName)
            .upload(storagePath, req.file.buffer, {
                contentType: req.file.mimetype,
                upsert: true,
            });

        if (uploadError) {
            throw uploadError;
        }

        const { data: publicUrlData } = supabase.storage
            .from(bucketName)
            .getPublicUrl(storagePath);

        const avatarUrl = publicUrlData.publicUrl;
        await persistAvatarUrl(userId, avatarUrl);

        res.json({ avatar_url: avatarUrl });
    } catch (error) {
        console.error('Error uploading profile avatar:', error);
        res.status(500).json({ error: error.message || 'Failed to upload avatar.' });
    }
});

// Example Node.js/Express route for a Supabase backend
router.post('/log-activity', optionalAuth, async (req, res) => {
    const { activityType, activityId, description } = req.body;
    if (req.body.userId && req.body.userId !== 'anonymous' && req.body.userId !== req.user?.id) return res.status(req.user ? 403 : 401).json({error:'Account access denied.'});
    let userId = req.user?.id || null;


    if(userId === 'anonymous'){
        //set user id to null for anonymous users
        userId = null;
    }
   

    // Log the new activity
    const { data, error } = await supabase
        .from('user_activities')
        .insert([
            {
                user_id: userId,
                activity_type: activityType,
                activity_date: new Date().toISOString().split('T')[0],
                activity_id: activityId,
                description: description || null,
            },
        ]);

    if (error) {
        console.error('Error logging user activity:', error);
        return res.status(500).send('Failed to log activity.');
    }

    res.status(200).json({ message: 'Activity logged successfully.' });
});

// New API route to calculate and return the user's streak
router.get('/streak/:userId/:activityType', authenticateUser, ownAccount, async (req, res) => {
    const { userId, activityType } = req.params;

    if (!userId || !activityType) {
        return res.status(400).send('Missing user ID or activity type.');
    }

    try {
        const { data: activities, error } = await supabase
            .from('user_activities')
            .select('activity_date')
            .eq('user_id', userId)
            .eq('activity_type', activityType)
            .order('activity_date', { ascending: false }); // Get most recent activities first

        if (error) {
            console.error('Error fetching activities for streak:', error);
            return res.status(500).send('Database error.');
        }

        if (!activities || activities.length === 0) {
            return res.status(200).json({ streak: 0 }); // No activities found, streak is 0
        }

        // Streak calculation logic
        let streak = 0;
        let today = new Date();
        today.setHours(0, 0, 0, 0); // Set time to midnight for accurate date comparison

        // Check if the most recent activity was today. If not, the streak is 0.
        const mostRecentDate = new Date(activities[0].activity_date);
        //check and see if the most recent date was yesterday
        if (mostRecentDate.getTime() === today.getTime() - 86400000) {
            streak = 1;
        }
        //else if most recent date was two days ago 
        else if (mostRecentDate.getTime() < today.getTime() - 172800000) {
            // Most recent activity was yesterday, streak starts at 1
            const yesterday = new Date(today);
            yesterday.setDate(today.getDate() - 2);
            if (mostRecentDate.getTime() === yesterday.getTime()) {
                streak = 1;
            } else {
                return res.status(200).json({ streak: 0 }); // No activity yesterday or today, so streak is 0
            }
        }

        // Iterate through the rest of the activities
        for (let i = 1; i < activities.length; i++) {
            const currentDate = new Date(activities[i - 1].activity_date);
            const previousDate = new Date(activities[i].activity_date);

            // Calculate the difference in days
            const oneDay = 1000 * 60 * 60 * 24;
            const diffInDays = Math.round((currentDate.getTime() - previousDate.getTime()) / oneDay);

            // If consecutive, increment the streak
            if (diffInDays === 1) {
                streak++;
            } else {
                // If the dates are not consecutive, the streak is broken
                break;
            }
        }

        return res.status(200).json({ streak });

    } catch (err) {
        console.error('Error calculating streak:', err);
        res.status(500).send('Server error.');
    }
});

// New Endpoint: Contact Form
router.post('/contact', async (req, res) => {
    const { name, email, message } = req.body;

    if (!name || !email || !message) {
        return res.status(400).json({ error: 'Name, email, and message are required.' });
    }

    try {
        const { data, error } = await supabase
            .from('contact')
            .insert([
                { name, email, message, created_at: new Date().toISOString() }
            ]);

        if (error) {
            console.error('Error saving contact:', error);
            return res.status(500).json({ error: 'Failed to save contact message.' });
        }

        res.status(200).json({ message: 'Contact message saved successfully.' });
    } catch (error) {
        console.error('Unhandled error in /contact:', error);
        res.status(500).json({ error: 'An unexpected error occurred.' });
    }
});

router.post('/feedback', authenticateUser, ownAccount, async (req, res) => {
    const { contentId, contentType, feedback } = req.body;
    const userId = req.user.id;
    if (!feedback || !Number.isInteger(feedback.rating) || feedback.rating < 1 || feedback.rating > 5 || typeof contentId !== 'string' || contentId.length > 100 || typeof contentType !== 'string' || contentType.length > 40 || [feedback.positive,feedback.negative].some(value=>value != null && (typeof value !== 'string' || value.length > 2000))) return res.status(400).json({error:'Invalid feedback.'});
    // feedback = { rating, positive, negative }

    try {
        // 1. Archive the raw feedback
        const { error: insertError } = await supabase
            .from('content_feedback')
            .insert({
                user_id: userId,
                content_id: contentId,
                content_type: contentType,
                rating: feedback.rating,
                what_worked: feedback.positive,
                what_didnt_work: feedback.negative
            });

        if (insertError) throw insertError;

        // 2. Fetch current tuning notes
        const { data: profile } = await supabase
            .from('user_profiles')
            .select('ai_tuning_notes')
            .eq('user_id', userId)
            .single();

        const currentNotes = profile?.ai_tuning_notes || "No specific tuning yet.";

        // 3. AI Analysis: Generate new tuning instructions
                const systemPrompt = await getRenderedPrompt('user_feedback_tuning_generator', {
                        current_notes: currentNotes,
                        rating: feedback.rating,
                        positive_feedback: feedback.positive,
                        negative_feedback: feedback.negative
                });

        const completion = await chatCompletion(openai, 'chat', {
            messages: [{ role: "system", content: systemPrompt }]
        });

        const newTuningNotes = completion.choices[0].message.content;

        // 4. Update Profile
        await supabase
            .from('user_profiles')
            .update({ ai_tuning_notes: newTuningNotes })
            .eq('user_id', userId);

        res.json({ success: true, newNotes: newTuningNotes });

    } catch (error) {
        console.error('Feedback Error:', error);
        res.status(500).json({ error: error.message });
    }
});


// GET Followed Categories
router.get('/user-followed-categories/:userId', authenticateUser, ownAccount, async (req, res) => {
    const { userId } = req.params;
    try {
        const { data, error } = await supabase
            .from('user_followed_categories')
            .select('category_id')
            .eq('user_id', userId);

        if (error) throw error;
        // Return simple array of IDs: [1, 2, 5]
        res.json(data.map(row => row.category_id));
    } catch (error) {
        console.error('Error fetching followed categories:', error);
        res.status(500).json({ error: 'Failed to fetch followed categories' });
    }
});

// UPDATE Followed Categories (Bulk Replace)
router.post('/user-followed-categories/:userId', authenticateUser, ownAccount, async (req, res) => {
    const { userId } = req.params;
    const { categoryIds } = req.body; // Expects: { categoryIds: [1, 2, 3] }

    try {
        // 1. Delete existing relationships for this user
        const { error: deleteError } = await supabase
            .from('user_followed_categories')
            .delete()
            .eq('user_id', userId);

        if (deleteError) throw deleteError;

        // 2. Insert new relationships (if any selected)
        if (categoryIds && categoryIds.length > 0) {
            const rows = categoryIds.map(id => ({ user_id: userId, category_id: id }));
            const { error: insertError } = await supabase
                .from('user_followed_categories')
                .insert(rows);

            if (insertError) throw insertError;
        }

        res.json({ success: true });
    } catch (error) {
        console.error('Error updating followed categories:', error);
        res.status(500).json({ error: 'Failed to update followed categories' });
    }
});

// GET Followed Topics
router.get('/user-followed-topics/:userId', authenticateUser, ownAccount, async (req, res) => {
    const { userId } = req.params;
    try {
        const { data, error } = await supabase
            .from('user_followed_topics')
            .select('topic_id')
            .eq('user_id', userId);

        if (error) throw error;
        res.json(data.map(row => row.topic_id));
    } catch (error) {
        console.error('Error fetching followed topics:', error);
        res.status(500).json({ error: 'Failed to fetch followed topics' });
    }
});

// UPDATE Followed Topics (Bulk Replace)
router.post('/user-followed-topics/:userId', authenticateUser, ownAccount, async (req, res) => {
    const { userId } = req.params;
    const { topicIds } = req.body;

    try {
        const { error: deleteError } = await supabase
            .from('user_followed_topics')
            .delete()
            .eq('user_id', userId);

        if (deleteError) throw deleteError;

        if (topicIds && topicIds.length > 0) {
            const rows = topicIds.map(id => ({ user_id: userId, topic_id: id }));
            const { error: insertError } = await supabase
                .from('user_followed_topics')
                .insert(rows);

            if (insertError) throw insertError;
        }

        res.json({ success: true });
    } catch (error) {
        console.error('Error updating followed topics:', error);
        res.status(500).json({ error: 'Failed to update followed topics' });
    }
});

// UPDATE /log Endpoint (for Frontend)
router.post('/log', optionalAuth, async (req, res) => {
    const { level, action, message, details, duration } = req.body;
    const userId = req.user?.id || null;

    await logEvent(
        level || 'info',
        'frontend',
        userId,
        action || 'client_event',
        message,
        details,
        duration // <--- Pass duration here
    );

    res.status(200).send({ received: true });
});

router.post('/marketing/unsubscribe', async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const source = typeof req.body?.source === 'string' ? req.body.source.trim().slice(0, 100) : 'unknown';
    const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    if (!emailPattern.test(email)) {
        return res.status(400).json({ error: 'A valid email address is required.' });
    }

    try {
        const { error } = await supabase
            .from('marketing_unsubscribes')
            .upsert({
                email,
                source,
                unsubscribed_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
            }, { onConflict: 'email' });

        if (error) throw error;

        await logEvent(
            'info',
            'marketing',
            null,
            'unsubscribe',
            'Marketing unsubscribe recorded',
            { source }
        );

        res.status(200).json({ ok: true, email });
    } catch (error) {
        console.error('Error recording marketing unsubscribe:', error);
        res.status(500).json({ error: 'Failed to record unsubscribe request.' });
    }
});

// --- NEW: Create Stripe Checkout Session (Updated for Trials) ---
router.post('/create-checkout-session', authenticateUser, ownAccount, async (req, res) => {
    if (!stripeLayperson) return res.status(503).json({ error: { code: 'INTEGRATION_UNAVAILABLE', message: 'Subscriptions are not configured.', requestId: req.requestId } });
    const userId = req.user.id;
    const email = req.user.email;
    const isTrial = req.body.isTrial === true;

    try {
        const sessionConfig = {
            payment_method_types: ['card'],
            line_items: [
                {
                    price: process.env.STRIPE_PRICE_ID_PRO, 
                    quantity: 1,
                },
            ],
            mode: 'subscription',
            client_reference_id: userId,
            customer_email: email,
            // Use different redirect for onboarding success vs profile upgrade
            success_url: `${process.env.FRONTEND_URL || 'http://localhost:3000'}/home?success=true`,
            cancel_url: `${process.env.FRONTEND_URL || 'http://localhost:3000'}/home?canceled=true`,
        };

        // Add Trial Logic
        if (isTrial) {
            sessionConfig.subscription_data = {
                trial_period_days: 7
            };
        }

        const session = await stripeLayperson.checkout.sessions.create(sessionConfig);

        res.json({ url: session.url });
    } catch (error) {
        console.error('Error creating checkout session:', error);
        res.status(500).json({ error: 'Failed to create checkout session' });
    }
});

module.exports = router;
