import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { tokenizationResearchPreview } from '../ieee/scripts/ieee-tokenization-research-preview.mjs';

const POLICY = 'NAFT-SYNTHETIC-LOT-MICRO-UNIT-1TO1/v1';
const hash = x => '0x' + createHash('sha256').update(x).digest('hex');
export function prepareMintPlan(input, chainId, recipient) {
  if (![31337, 11155111].includes(chainId)) throw new Error('TESTNET_CHAIN_REQUIRED');
  if (typeof recipient !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(recipient) || /^0x0{40}$/.test(recipient)) throw new Error('INVALID_RECIPIENT');
  const preview = tokenizationResearchPreview(input);
  if (preview.mode !== 'SYNTHETIC_REGISTRY' || preview.tokenization_status !== 'SIMULATED_REFERENCE_ONLY') throw new Error('SYNTHETIC_REGISTRY_REQUIRED');
  const entries = preview.assets.filter(a => a.scenario_candidate);
  if (!entries.length) throw new Error('NO_ELIGIBLE_SYNTHETIC_LOTS');
  const seen = new Set();
  const calls = entries.map(a => {
    if (seen.has(a.source_evidence_digest)) throw new Error('DUPLICATE_EVIDENCE_DIGEST');
    seen.add(a.source_evidence_digest);
    const [whole, fraction = ''] = a.denomination_tco2e.split('.');
    const quantity = BigInt(whole) * 1000000n + BigInt(fraction.padEnd(6, '0'));
    return {
      serial: a.source_serial,
      method: 'issue(bytes32,bytes32,bytes32,bytes32,address,uint128)',
      args: ['0x' + a.hypothetical_erc1155_token_id, '0x' + preview.source_package_hash,
        '0x' + a.source_evidence_digest, hash(POLICY), recipient, quantity.toString()]
    };
  });
  return { schema: 'naft-testnet-mint-plan/1', chainId, policy: POLICY,
    previewReceiptHash: preview.receipt_hash, calls, testnetOnly: true,
    productionMintAuthorized: false, transactionSubmitted: false,
    humanIssuerApprovalRequired: true };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 5) throw new Error('Usage: node prepare.mjs fixture.json chainId recipient');
    const bytes = await readFile(process.argv[2]);
    if (bytes.length > 65536) throw new Error('INPUT_SIZE');
    console.log(JSON.stringify(prepareMintPlan(JSON.parse(bytes), Number(process.argv[3]), process.argv[4]), null, 2));
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
