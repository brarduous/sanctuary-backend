const { spawn } = require('node:child_process');
require('dotenv').config();
const { reportOperationalError } = require('../utils/operationalErrors');

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || !args[0]) throw new Error('A job command and name are required');
  let diagnostic;
  const child = spawn(command, args, { stdio: ['inherit','inherit','inherit','ipc'] });
  child.on('message', message => { diagnostic = message; });
  const forward = signal => child.kill(signal);
  process.on('SIGTERM', forward);
  process.on('SIGINT', forward);
  try {
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (exitCode, signal) => resolve(signal ? 1 : exitCode));
    });
    if (code) {
      await reportOperationalError(args[0], { code: 'CRON_JOB_FAILED', status: code }, { diagnostic });
    }
    process.exitCode = code;
  } finally {
    process.off('SIGTERM', forward);
    process.off('SIGINT', forward);
  }
}

main().catch(async error => {
  await reportOperationalError(process.argv[3] || 'scheduled_job', error);
  process.exitCode = 1;
});
