import { runControllerTick } from '../dist/controller.js';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const refreshBoardOnly = args.includes('--refresh-only');
const rootDir = 'C:\\projects\\ThienLabs';

const result = await runControllerTick({
  rootDir,
  dryRun,
  refreshBoardOnly,
});

console.log(JSON.stringify(result, null, 2));
