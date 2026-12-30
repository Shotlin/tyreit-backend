import { writeFileSync } from 'node:fs';
import { ERRORS } from '../src/contract/errors.ts';
import { buildOpenApi } from '../src/contract/openapi.ts';

const rows = Object.entries(ERRORS).map(([code, [status, meaning]]) => `| \`${code}\` | ${status} | ${meaning} |`);
writeFileSync(new URL('../contract/openapi.json', import.meta.url), buildOpenApi());
writeFileSync(new URL('../contract/errors.md', import.meta.url), `# Error codes (contract v1)\n\nGenerated from \`src/contract/errors.ts\`.\n\n| Code | HTTP | Meaning |\n|---|---|---|\n${rows.join('\n')}\n`);
console.log('contract written');
