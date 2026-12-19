require('dotenv').config();
const { runQualityJob } = require('../services/appQuality');

if (require.main === module) {
  const kind = process.argv.includes('--content') ? 'content' : 'operations';
  runQualityJob({ kind })
    .then(({ key, report, skipped }) => {
      const content = report?.content
        ? Object.fromEntries(Object.entries(report.content).map(([name, value]) => [name, {
          status: value.status,
          averages: value.averages,
          sampleCount: value.sampleCount,
          seriousConcernCount: value.seriousConcernCount
        }]))
        : undefined;
      console.log(JSON.stringify({
        key,
        skipped,
        releaseGate: report?.releaseGate,
        cronRequiresAttention: report?.cronRequiresAttention,
        checks: report?.checks,
        areas: report?.areas,
        content
      }));
      if (report?.cronRequiresAttention ?? (report?.releaseGate === 'needs_attention')) {
        process.send?.({checks:report.checks,privacy:report.areas?.privacy?.status,kind});
        process.exitCode = 1;
      }
    })
    .catch(error => {
      console.error('[App Quality]', error.message);
      process.exitCode = 1;
    });
}
