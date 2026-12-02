const cron = require('node-cron');
const config = require('./config');
const { runDigest } = require('./lib/digest');

function startCron() {
  cron.schedule(config.digestCron, async () => {
    console.log(`[${new Date().toISOString()}] Running daily open-ticket digest...`);
    try {
      const results = await runDigest();
      console.log(`Digest done: ${results.length} project digest(s) dispatched.`);
    } catch (e) {
      console.error('Digest job failed:', e);
    }
  }, { name: 'daily-open-ticket-digest' });
  console.log(`Daily digest cron scheduled: "${config.digestCron}" (server time)`);
}

module.exports = { startCron };
