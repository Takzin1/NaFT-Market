#!/usr/bin/env node
// Writes docs/openapi.json from the route table used by the server.
import {writeFileSync} from 'node:fs';
import {buildOpenApi} from '../apps/market-api/routes.mjs';
writeFileSync(new URL('../docs/openapi.json', import.meta.url), JSON.stringify(buildOpenApi(), null, 2) + '\n');
console.log('docs/openapi.json written');
