import fs from 'node:fs';
import { checkRuntime } from './check-runtime.ts';

checkRuntime({ dev: true });
function checkSources(directory: string) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') checkSources(file);
    } else if (/\.(?:[cm]?jsx?|py)$/i.test(file)) throw new Error(`Expected TypeScript source: ${file}`);
  }
}

for (const directory of ['src', 'scripts', 'test']) checkSources(directory);
