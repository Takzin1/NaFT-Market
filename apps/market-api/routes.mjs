/**
 * HTTP route table. The same table drives request handling and the generated OpenAPI
 * document, so documented and implemented routes cannot drift apart.
 *
 * auth: 'public'   — anonymised market data, no token
 *       'user'     — Bearer session token; `roles` restricts further
 *       'internal' — HMAC-signed service-to-service call from loopback only; never a user token
 * Mutations (`command`) additionally require an Idempotency-Key header and are executed
 * through MarketService.execute (role check, validation, transaction, audit, journal).
 */
import {commandSchema} from '../../packages/market-core/market-service.mjs';
import {commandSecurity} from '../../packages/market-core/institutional-service.mjs';
import {S} from '../../packages/shared/schema.mjs';
import {PROVIDER_SCENARIOS} from '../../adapters/settlement-providers/mock-providers.mjs';

const R = (method, path, spec) => Object.assign({method, path}, spec);
export const ROUTES = Object.freeze([
  // Session (sandbox personas only)
  R('GET', '/api/v1/sandbox/personas', {auth: 'public', summary: 'Sandbox personas available for demo login', tag: 'Session'}),
  R('POST', '/api/v1/session/demo-login', {auth: 'public', summary: 'Start a sandbox session for one persona (no passwords; research sandbox only)', tag: 'Session',
    body: {type: 'object', required: ['user_id'], properties: {user_id: {type: 'string', maxLength: 40}}}}),
  R('POST', '/api/v1/session/logout', {auth: 'user', summary: 'End the current session', tag: 'Session'}),
  R('GET', '/api/v1/session/me', {auth: 'user', summary: 'Current persona, tenant and roles', tag: 'Session'}),
  // Market data
  R('GET', '/api/v1/market/status', {auth: 'public', summary: 'Halt state, settlement mode, pricing health, feeds and event sources', tag: 'Market'}),
  R('GET', '/api/v1/market/assets', {auth: 'public', summary: 'Synthetic assets with tradability, best bid/ask and last sandbox trade', tag: 'Market', query: ['category', 'status', 'q']}),
  R('GET', '/api/v1/market/assets/:id', {auth: 'public', summary: 'One asset with every independent state axis', tag: 'Market'}),
  R('GET', '/api/v1/market/assets/:id/profile', {auth: 'public', summary: 'Asset attributes, each labelled with its source (synthetic registry, NaFT research, market, registrant)', tag: 'Market'}),
  R('GET', '/api/v1/market/listings', {auth: 'public', summary: 'Fixed-price listings (resting SELL orders) a buyer can take', tag: 'Market', query: ['asset_id']}),
  R('GET', '/api/v1/market/orderbook/:id', {auth: 'public', summary: 'Order book of one asset in one settlement currency', tag: 'Market', query: ['currency']}),
  R('GET', '/api/v1/market/trades', {auth: 'public', summary: 'Anonymised sandbox trade history', tag: 'Market', query: ['asset_id', 'limit']}),
  // Trading
  R('POST', '/api/v1/quotes', {auth: 'user', command: 'REQUEST_QUOTE', summary: 'Expiring settlement estimate (not an offer)', tag: 'Trading'}),
  R('POST', '/api/v1/orders', {auth: 'user', command: 'PLACE_ORDER', summary: 'Place a limit order (SELL creates a listing)', tag: 'Trading'}),
  R('POST', '/api/v1/orders/:id/cancel', {auth: 'user', command: 'CANCEL_ORDER', param: 'order_id', summary: 'Cancel an own open order', tag: 'Trading'}),
  R('POST', '/api/v1/listings/:id/buy', {auth: 'user', command: 'BUY_LISTING', param: 'listing_id', summary: 'Fixed-price purchase of one listing at its price (expected_price guards against a changed price)', tag: 'Trading'}),
  R('POST', '/api/v1/rfqs', {auth: 'user', command: 'CREATE_RFQ', summary: 'Request for quote; one invited tenant makes it a bilateral trade', tag: 'Trading'}),
  R('GET', '/api/v1/rfqs', {auth: 'user', summary: 'RFQs visible to the caller (own, open to all, or invited); sellers see only their own responses', tag: 'Trading'}),
  R('POST', '/api/v1/rfqs/:id/responses', {auth: 'user', command: 'RESPOND_RFQ', param: 'rfq_id', summary: 'Firm quote backed by reserved units', tag: 'Trading'}),
  R('POST', '/api/v1/rfqs/:id/cancel', {auth: 'user', command: 'CANCEL_RFQ', param: 'rfq_id', summary: 'Cancel an own open RFQ (all responses lapse)', tag: 'Trading'}),
  R('POST', '/api/v1/rfq-responses/:id/accept', {auth: 'user', command: 'ACCEPT_RFQ_RESPONSE', param: 'response_id', summary: 'Accept one firm quote; eligibility is re-checked before the fill', tag: 'Trading'}),
  R('POST', '/api/v1/rfq-responses/:id/withdraw', {auth: 'user', command: 'WITHDRAW_RFQ_RESPONSE', param: 'response_id', summary: 'Withdraw an own open quote and release its units', tag: 'Trading'}),
  R('GET', '/api/v1/portfolio', {auth: 'user', summary: 'Holdings, orders, trades, settlements and retirements of the caller’s tenant', tag: 'Trading'}),
  R('GET', '/api/v1/wallet/balance', {auth: 'user', summary: 'Simulated SIM-USDC / SIM-JPYC balances (not real stablecoins)', tag: 'Trading'}),
  R('POST', '/api/v1/retirements/simulate', {auth: 'user', command: 'RETIRE', summary: 'Simulated retirement (not a registry retirement)', tag: 'Trading'}),
  R('POST', '/api/v1/retirement-requests', {auth: 'user', command: 'REQUEST_RETIREMENT', summary: 'Retirement request: units are held until a registry event confirms or rejects it', tag: 'Trading'}),
  R('GET', '/api/v1/retirement-requests', {auth: 'user', summary: 'Retirement requests of the caller’s tenant (staff: all)', tag: 'Trading'}),
  R('POST', '/api/v1/retirement-requests/:id/cancel', {auth: 'user', command: 'CANCEL_RETIREMENT_REQUEST', param: 'request_id', summary: 'Cancel an own pending retirement request', tag: 'Trading'}),
  // Settlement
  R('POST', '/api/v1/settlements/simulate', {auth: 'user', command: 'RETRY_SETTLEMENT', summary: 'Run a simulated settlement attempt for a retryable settlement', tag: 'Settlement'}),
  R('GET', '/api/v1/settlements/:id', {auth: 'user', summary: 'One settlement (participants and staff only)', tag: 'Settlement'}),
  R('POST', '/api/v1/settlements/:id/resolve', {auth: 'user', roles: ['RISK_OFFICER'], command: 'RESOLVE_HELD_SETTLEMENT', param: 'settlement_id', summary: 'Release or unwind a held settlement', tag: 'Settlement'}),
  // Registry and evidence
  R('POST', '/api/v1/assets', {auth: 'user', roles: ['SELLER'], command: 'REGISTER_ASSET', summary: 'Register an independent synthetic asset backed by imported evidence', tag: 'Registry'}),
  R('POST', '/api/v1/assets/:id/reconfirm-rights', {auth: 'user', roles: ['SELLER'], command: 'RECONFIRM_RIGHTS', param: 'asset_id', summary: 'Mock rights reconfirmation by the synthetic registry adapter', tag: 'Registry'}),
  R('GET', '/api/v1/evidence', {auth: 'user', summary: 'Imported evidence packages', tag: 'Evidence'}),
  R('GET', '/api/v1/evidence/catalog', {auth: 'user', roles: ['SELLER', 'MARKET_ADMIN', 'RISK_OFFICER'], summary: 'Packages available in the loaded NaFT evidence bundle', tag: 'Evidence'}),
  R('POST', '/api/v1/evidence/import', {auth: 'user', roles: ['SELLER'], command: 'IMPORT_EVIDENCE', summary: 'Import and verify a NaFT Compiler Package Envelope or BlueCarbon receipt', tag: 'Evidence',
    body: {type: 'object', properties: {bundle_package_hash: S.hex64, kind: {type: 'string', enum: ['NAFT_COMPILER_PACKAGE', 'NAFT_BLUECARBON_RECEIPT']}, envelope: {type: 'object', additionalProperties: true}, receipt: {type: 'object', additionalProperties: true},
      source_repository: {type: 'string', maxLength: 120}, source_commit: {type: 'string', maxLength: 40}}}}),
  R('GET', '/api/v1/evidence/:id', {auth: 'user', summary: 'Redacted evidence package view with provenance graph and lineage', tag: 'Evidence'}),
  // Risk and audit
  R('GET', '/api/v1/risk/alerts', {auth: 'user', roles: ['RISK_OFFICER', 'MARKET_ADMIN'], summary: 'Risk alerts and settled-trade risk notices', tag: 'Risk'}),
  R('POST', '/api/v1/risk/alerts/:id/ack', {auth: 'user', roles: ['RISK_OFFICER', 'MARKET_ADMIN'], command: 'ACK_ALERT', param: 'alert_id', summary: 'Acknowledge an alert', tag: 'Risk'}),
  R('GET', '/api/v1/risk/reverifications', {auth: 'user', roles: ['RISK_OFFICER', 'MARKET_ADMIN'], summary: 'Re-verification requests with unmet preconditions', tag: 'Risk'}),
  R('GET', '/api/v1/risk/held-settlements', {auth: 'user', roles: ['RISK_OFFICER', 'MARKET_ADMIN'], summary: 'Settlements on hold waiting for a release or unwind decision', tag: 'Risk'}),
  R('POST', '/api/v1/risk/reverifications/:id/decision', {auth: 'user', roles: ['RISK_OFFICER'], command: 'DECIDE_REVERIFICATION', param: 'request_id', summary: 'Human decision: RESUME, REQUEST_MORE_EVIDENCE or DELIST', tag: 'Risk'}),
  R('GET', '/api/v1/audit/events', {auth: 'user', roles: ['RISK_OFFICER', 'MARKET_ADMIN', 'AUDITOR'], summary: 'Hash-chained audit log (latest first) with chain verification', tag: 'Audit', query: ['subject', 'action', 'limit']}),
  R('GET', '/api/v1/audit/export', {auth: 'user', roles: ['RISK_OFFICER', 'MARKET_ADMIN', 'AUDITOR'], summary: 'Whole audit chain as one JSON document, verified as it is exported', tag: 'Audit'}),
  R('POST', '/api/v1/internal/registry-events', {auth: 'internal', command: 'INGEST_REGISTRY_EVENT', summary: 'Registry event such as a retirement confirmation (HMAC-signed, loopback only, not for users)', tag: 'Internal', internal: true}),
  R('POST', '/api/v1/internal/impact-events', {auth: 'internal', command: 'INGEST_IMPACT_EVENT', summary: 'dMRV change event (HMAC-signed, loopback only, not for users)', tag: 'Internal', internal: true}),
  R('POST', '/api/v1/internal/node-delta-events', {auth: 'internal', command: 'INGEST_NODE_DELTA_EVENT', summary: 'Node-level evidence change event naft-node-delta-event/1 (HMAC-signed, loopback only, not for users)', tag: 'Internal', internal: true}),
  // Evidence-aware control (P83; staff only, read-only views)
  R('GET', '/api/v1/risk/control-decisions', {auth: 'user', roles: ['RISK_OFFICER', 'MARKET_ADMIN'], summary: 'Node-level control decisions (latest first)', tag: 'Risk'}),
  R('GET', '/api/v1/risk/control-decisions/:id', {auth: 'user', roles: ['RISK_OFFICER', 'MARKET_ADMIN'], summary: 'One control decision: reasons, dependency paths, applied effects, record hash', tag: 'Risk'}),
  R('GET', '/api/v1/risk/assets/:id/impact', {auth: 'user', roles: ['RISK_OFFICER', 'MARKET_ADMIN'], summary: 'Impact Explorer: dependency graph of one asset and what a stop would touch (read-only)', tag: 'Risk'}),
  // Producer distribution (P82; simulated payouts; never public)
  R('POST', '/api/v1/distribution/producers', {auth: 'user', roles: ['COOP_ADMIN'], command: 'REGISTER_PRODUCER', summary: 'Register a synthetic producer (no real name, account or coordinates)', tag: 'Distribution'}),
  R('GET', '/api/v1/distribution/producers', {auth: 'user', roles: ['COOP_ADMIN', 'RISK_OFFICER', 'MARKET_ADMIN'], summary: 'Producers of the caller’s cooperative (staff: all)', tag: 'Distribution'}),
  R('GET', '/api/v1/distribution/producers/:id/statement', {auth: 'user', roles: ['COOP_ADMIN', 'PRODUCER', 'RISK_OFFICER', 'MARKET_ADMIN'], summary: 'One producer’s statement (the producer, the cooperative or staff; others get 404)', tag: 'Distribution'}),
  R('GET', '/api/v1/distribution/statements/me', {auth: 'user', roles: ['PRODUCER'], summary: 'Statements of the producers linked to the caller’s login', tag: 'Distribution'}),
  R('POST', '/api/v1/distribution/policies', {auth: 'user', roles: ['COOP_ADMIN'], command: 'CREATE_DISTRIBUTION_POLICY', summary: 'Create a distribution policy version (draft)', tag: 'Distribution'}),
  R('GET', '/api/v1/distribution/policies', {auth: 'user', roles: ['COOP_ADMIN', 'RISK_OFFICER', 'MARKET_ADMIN'], summary: 'Distribution policies and versions', tag: 'Distribution'}),
  R('POST', '/api/v1/distribution/policies/:id/approve', {auth: 'user', roles: ['COOP_ADMIN'], command: 'APPROVE_DISTRIBUTION_POLICY', param: 'policy_id', summary: 'Approve a draft policy (approver must differ from creator)', tag: 'Distribution'}),
  R('POST', '/api/v1/distribution/settlements/:id/distribute', {auth: 'user', roles: ['COOP_ADMIN'], command: 'DISTRIBUTE_SETTLEMENT', param: 'settlement_id', summary: 'Distribute a settlement that completed before the policy was approved', tag: 'Distribution'}),
  R('GET', '/api/v1/distribution/runs', {auth: 'user', roles: ['COOP_ADMIN', 'RISK_OFFICER', 'MARKET_ADMIN'], summary: 'Distribution runs (one per settled trade)', tag: 'Distribution'}),
  R('GET', '/api/v1/distribution/runs/:id', {auth: 'user', roles: ['COOP_ADMIN', 'RISK_OFFICER', 'MARKET_ADMIN'], summary: 'One run with its calculation basis and allocations', tag: 'Distribution'}),
  R('POST', '/api/v1/distribution/runs/:id/release-holdback', {auth: 'user', roles: ['COOP_ADMIN'], command: 'RELEASE_HOLDBACK', param: 'run_id', summary: 'Release a run’s holdback to producers by the pinned policy', tag: 'Distribution'}),
  R('POST', '/api/v1/distribution/adjustments', {auth: 'user', roles: ['COOP_ADMIN'], command: 'ADJUST_DISTRIBUTION', summary: 'Record a delisting adjustment or a policy correction (new entries only)', tag: 'Distribution'}),
  R('GET', '/api/v1/distribution/adjustments', {auth: 'user', roles: ['COOP_ADMIN', 'RISK_OFFICER', 'MARKET_ADMIN'], summary: 'Adjustments and simulated recovery claims', tag: 'Distribution'}),
  R('POST', '/api/v1/distribution/payouts/prepare', {auth: 'user', roles: ['COOP_ADMIN'], command: 'PREPARE_PAYOUTS', summary: 'Create simulated payout instructions for releasable allocations', tag: 'Distribution'}),
  R('POST', '/api/v1/distribution/payouts/execute-due', {auth: 'user', roles: ['COOP_ADMIN'], command: 'EXECUTE_DUE_PAYOUTS', summary: 'Execute payouts whose value date has come (simulated; retries failed ones)', tag: 'Distribution'}),
  R('POST', '/api/v1/distribution/payouts/:id/confirm-arrival', {auth: 'user', roles: ['COOP_ADMIN'], command: 'CONFIRM_PAYOUT_ARRIVAL', param: 'payout_id', summary: 'Record a simulated arrival notice for a sent transfer', tag: 'Distribution'}),
  R('POST', '/api/v1/distribution/payouts/:id/return', {auth: 'user', roles: ['COOP_ADMIN'], command: 'RETURN_PAYOUT', param: 'payout_id', summary: 'Cancel before sending, or simulate a recall (組戻し) after sending', tag: 'Distribution'}),
  R('GET', '/api/v1/distribution/payouts', {auth: 'user', roles: ['COOP_ADMIN', 'RISK_OFFICER', 'MARKET_ADMIN'], summary: 'Simulated payout instructions', tag: 'Distribution'}),
  R('GET', '/api/v1/distribution/schedule', {auth: 'user', roles: ['COOP_ADMIN', 'RISK_OFFICER', 'MARKET_ADMIN'], summary: 'Open payouts by value date (business calendar, cutoff)', tag: 'Distribution'}),
  R('GET', '/api/v1/risk/frozen-allocations', {auth: 'user', roles: ['RISK_OFFICER', 'MARKET_ADMIN'], summary: 'Frozen producer allocations by asset, with reasons and resume conditions', tag: 'Risk'}),
  R('GET', '/api/v1/settlement/rails', {auth: 'public', summary: 'Simulated payout rails and their properties (no bank or chain connection)', tag: 'Settlement'}),
  R('GET', '/api/v1/settlement/calendar', {auth: 'public', summary: 'Synthetic business-day calendar (versioned offline data)', tag: 'Settlement', query: ['from', 'days']}),
  // Institutional trust and compliance (synthetic only)
  R('GET', '/api/v1/institutional/me', {auth: 'user', summary: 'Own institutional participant record and cases', tag: 'Compliance'}),
  R('GET', '/api/v1/institutional/cases', {auth: 'user', roles: ['RISK_OFFICER'], summary: 'Compliance review queue (risk staff)', tag: 'Compliance'}),
  R('GET', '/api/v1/institutional/cases/:id', {auth: 'user', roles: ['RISK_OFFICER'], summary: 'One case and the recorded risk evaluation', tag: 'Compliance'}),
  R('GET', '/api/v1/institutional/policies', {auth: 'user', roles: ['RISK_OFFICER', 'MARKET_ADMIN'], summary: 'Policy activation history and active policy hash', tag: 'Compliance'}),
  R('GET', '/api/v1/institutional/directory', {auth: 'user', roles: ['RISK_OFFICER', 'MARKET_ADMIN'], summary: 'Synthetic organizations and verification subjects (staff)', tag: 'Compliance'}),
  ...[
    ['organizations', 'REGISTER_ORGANIZATION', 'Register a synthetic organization'],
    ['participants', 'REGISTER_PARTICIPANT', 'Register an unverified synthetic participant'],
    ['authority', 'SET_PARTICIPANT_AUTHORITY', 'Delegate or revoke organization authority'],
    ['policies', 'PUBLISH_INSTITUTIONAL_POLICY', 'Publish a versioned policy'],
    ['policies/rollback', 'ROLLBACK_INSTITUTIONAL_POLICY', 'Schedule a prior policy version']
  ].map(([path, command, summary]) => R('POST', '/api/v1/institutional/' + path, {auth: 'user', roles: ['MARKET_ADMIN'], command, summary, tag: 'Compliance'})),
  ...[
    ['review', 'START_PARTICIPANT_REVIEW', 'Start a new verification generation'],
    ['decision', 'DECIDE_PARTICIPANT', 'Record human participant review']
  ].map(([path, command, summary]) => R('POST', '/api/v1/institutional/participants/:id/' + path,
    {auth: 'user', roles: ['RISK_OFFICER'], command, param: 'participant_id', summary, tag: 'Compliance'})),
  R('POST', '/api/v1/institutional/participants/:id/mock-verification', {auth: 'user', roles: ['RISK_OFFICER'],
    summary: 'Run one synthetic check through the verification adapter', tag: 'Compliance', body: {type: 'object',
      required: ['kind', 'generation', 'sequence', 'scenario'], properties: {
        kind: commandSchema('INGEST_VERIFICATION_EVENT').properties.body.properties.kind,
        generation: {type: 'integer', minimum: 1}, sequence: {type: 'integer', minimum: 1},
        scenario: {type: 'string', enum: ['CLEAR', 'FLAG', 'OUTAGE', 'TIMEOUT', 'MALFORMED', 'EXPIRED']}
      }}}),
  R('POST', '/api/v1/institutional/approvals', {auth: 'user', roles: ['TRADER'], command: 'PROPOSE_INSTITUTIONAL_APPROVAL', summary: 'Propose exact command content or an offline hash for maker-checker approval', tag: 'Compliance'}),
  R('GET', '/api/v1/institutional/approvals', {auth: 'user', roles: ['TRADER'], summary: 'Reviewable approvals of the caller’s organization', tag: 'Compliance'}),
  R('POST', '/api/v1/institutional/approvals/:id/execute', {auth: 'user', roles: ['TRADER'], summary: 'Execute the approved command with its bound idempotency key', tag: 'Compliance',
    body: {type: 'object', additionalProperties: false, properties: {}}}),
  R('POST', '/api/v1/institutional/approvals/:id/sign', {auth: 'user', roles: ['TRADER'], command: 'SIGN_INSTITUTIONAL_APPROVAL', param: 'approval_id', summary: 'Approve a command hash as an independent checker', tag: 'Compliance'}),
  R('POST', '/api/v1/institutional/cases/:id/action', {auth: 'user', roles: ['TRADER', 'RISK_OFFICER'], command: 'ACT_ON_COMPLIANCE_CASE', param: 'case_id', summary: 'Assign, restrict, resolve, escalate, or appeal a case', tag: 'Compliance'}),
  R('POST', '/api/v1/internal/verification-events', {auth: 'internal', command: 'INGEST_VERIFICATION_EVENT', body: commandSchema('INGEST_VERIFICATION_EVENT').properties.body,
    summary: 'Mock verification result, signed with the verification-specific HMAC key', tag: 'Internal', internal: true}),
  // Phase IV: delivery-versus-payment settlement (SIM units, mock providers, local research chain model only)
  R('GET', '/api/v1/dvp-settlements', {auth: 'user', summary: 'DvP settlements visible to the caller (parties: own; staff and auditors: all) with an overview', tag: 'DvP'}),
  R('GET', '/api/v1/dvp-wallet', {auth: 'user', summary: 'Ledger layers per instrument (available, reserved, in flight, settled, fees, corrections): parties their own tenant, staff and auditors every DvP tenant', tag: 'DvP'}),
  R('GET', '/api/v1/dvp-settlements/:id', {auth: 'user', summary: 'One DvP settlement with its state history, ledger amounts and external references', tag: 'DvP'}),
  R('POST', '/api/v1/dvp-settlements', {auth: 'user', roles: ['TRADER'], command: 'PROPOSE_DVP_SETTLEMENT', summary: 'Seller proposes a bilateral DvP settlement to a buyer tenant (units are reserved)', tag: 'DvP'}),
  R('POST', '/api/v1/dvp-settlements/:id/accept', {auth: 'user', roles: ['TRADER'], command: 'ACCEPT_DVP_SETTLEMENT', param: 'dvp_id', summary: 'Buyer accepts; eligibility and limits are checked and funds are reserved', tag: 'DvP'}),
  R('POST', '/api/v1/dvp-settlements/:id/cancel', {auth: 'user', roles: ['TRADER', 'MARKET_ADMIN'], command: 'CANCEL_DVP_SETTLEMENT', param: 'dvp_id', summary: 'Cancel before execution; reservations are released', tag: 'DvP'}),
  R('POST', '/api/v1/dvp-settlements/:id/prepare', {auth: 'user', roles: ['MARKET_ADMIN'], command: 'PREPARE_DVP_SETTLEMENT', param: 'dvp_id', summary: 'Record and hash the verification context (MRV, eligibility, policy, contract version)', tag: 'DvP'}),
  R('POST', '/api/v1/dvp-settlements/:id/execute', {auth: 'user', roles: ['MARKET_ADMIN'], command: 'EXECUTE_DVP_SETTLEMENT', param: 'dvp_id', summary: 'Re-check the conditions against the prepared context hash and execute once', tag: 'DvP'}),
  R('GET', '/api/v1/dvp-settlements/:id/reverification', {auth: 'user', summary: 'Historical validity and current conformity under the recorded and the current policy (read-only)', tag: 'DvP'}),
  R('GET', '/api/v1/dvp-settlements/:id/evidence', {auth: 'user', summary: 'Signed settlement evidence bundle (Ed25519 by a key generated for this process; not a certification)', tag: 'DvP'}),
  R('GET', '/api/v1/reconciliation', {auth: 'user', roles: ['MARKET_ADMIN', 'RISK_OFFICER', 'AUDITOR'], summary: 'Reconciliation runs, exceptions and provider notices', tag: 'Reconciliation'}),
  R('POST', '/api/v1/reconciliation/runs', {auth: 'user', roles: ['MARKET_ADMIN', 'RISK_OFFICER'], command: 'RUN_SETTLEMENT_RECONCILIATION', summary: 'Three-layer reconciliation of the journal and ledger against payment and registry statements', tag: 'Reconciliation'}),
  R('POST', '/api/v1/reconciliation/exceptions/:id/propose', {auth: 'user', roles: ['RISK_OFFICER'], command: 'PROPOSE_SETTLEMENT_RESOLUTION', param: 'exception_id', summary: 'Propose a resolution for an exception (first of two people)', tag: 'Reconciliation'}),
  R('POST', '/api/v1/reconciliation/exceptions/:id/approve', {auth: 'user', roles: ['RISK_OFFICER'], command: 'APPROVE_SETTLEMENT_RESOLUTION', param: 'exception_id', summary: 'Approve or reject the proposed resolution (a different risk officer)', tag: 'Reconciliation'}),
  R('GET', '/api/v1/settlement/providers', {auth: 'user', summary: 'Settlement provider descriptors (mock and local research only) and settlement-unit candidates that are not integrated', tag: 'DvP'}),
  R('POST', '/api/v1/internal/settlement-notices', {auth: 'internal', command: 'INGEST_SETTLEMENT_NOTICE', body: commandSchema('INGEST_SETTLEMENT_NOTICE').properties.body,
    summary: 'Settlement provider notice, signed with the settlement-specific HMAC key (loopback only, not for users)', tag: 'Internal', internal: true}),
  R('POST', '/api/v1/admin/settlement/mock-provider-step', {auth: 'user', roles: ['MARKET_ADMIN'], summary: 'Sandbox only: have a mock provider play one scenario and relay its notices through the signed internal path', tag: 'Admin',
    body: {type: 'object', required: ['dvp_id', 'scenario'], properties: {dvp_id: S.id('DVP'), scenario: {type: 'string', enum: PROVIDER_SCENARIOS.slice()}}}}),
  R('POST', '/api/v1/admin/settlement/reconcile-mock', {auth: 'user', roles: ['MARKET_ADMIN', 'RISK_OFFICER'], summary: 'Sandbox only: fetch the mock provider statements and run a reconciliation with them', tag: 'Admin',
    body: {type: 'object', required: ['method'], properties: {method: {type: 'string', enum: ['ESCROW', 'ONCHAIN_LOCAL']}}}}),
  // Phase IV environmental value: rights state of synthetic credits and synthetic registry reconciliation
  R('GET', '/api/v1/rights/model', {auth: 'public', summary: 'The twelve rights states, their transitions, approvers, conditions and dispute codes (data, not a legal model)', tag: 'Rights'}),
  R('GET', '/api/v1/market/credits', {auth: 'public', summary: 'Public credit summaries: state, methodology, result and registry references; no inputs, documents or personal data', tag: 'Rights'}),
  R('GET', '/api/v1/credits', {auth: 'user', summary: 'Credit rights records visible to the caller (registrant and holder: their own; staff and auditors: all)', tag: 'Rights'}),
  R('GET', '/api/v1/credits/:id', {auth: 'user', summary: 'One credit with its hash-chained history, current re-computation, evidence lineage, findings and conflicts', tag: 'Rights'}),
  R('GET', '/api/v1/credits/:id/verification-package', {auth: 'user', summary: 'Signed credit verification package v2 (manifest, evidence and Merkle proofs, methodology pack, inputs, result, lineage, history, reconciliation, trades); for parties, staff, auditors and tenants that traded the linked asset. Not a certification', tag: 'Rights'}),
  R('GET', '/api/v1/credit-package-keys', {auth: 'public', summary: 'Ed25519 public key that signs credit verification packages in this process (generated at start; confirm it by a separate channel before trusting it)', tag: 'Rights'}),
  R('GET', '/api/v1/credits/:id/assurance', {auth: 'user', summary: 'Ten independent assurance layers (claim, evidence, result, attestation, registry, legal basis, asset, token, retirement, dispute) and three separate claim checks (double issuance, double counting, double transfer). Read-only; no layer or check decides a purchase', tag: 'Rights'}),
  R('GET', '/api/v1/credits/:id/methodology-impact', {auth: 'user', summary: 'Research what-if: the record quantified under every version of its methodology (read-only; the record keeps its version)', tag: 'Rights'}),
  R('GET', '/api/v1/credits/:id/valuation', {auth: 'user', summary: 'Research valuation of the research estimate; no observed market price exists in the sandbox, so the headline stays missing', tag: 'Rights', query: ['currency']}),
  R('GET', '/api/v1/rights-model', {auth: 'public', summary: 'The rights state model: 12 states, transitions with who may request them, approvals, conditions and evidence fields, and dispute codes', tag: 'Rights'}),
  R('GET', '/api/v1/methodologies', {auth: 'public', summary: 'Methodology registry: frozen packs by id and version, provenance, status and supersedes', tag: 'Rights'}),
  R('GET', '/api/v1/methodologies/:id', {auth: 'public', summary: 'Every version of one methodology with its frozen pack (formulas, parameters with sources, inputs, conditions) and the changes between versions', tag: 'Rights'}),
  R('GET', '/api/v1/sandbox/carbon-activities', {auth: 'user', roles: ['SELLER'], summary: 'Synthetic carbon activities and documents the sandbox seller may submit (fixtures; not real farms or measurements)', tag: 'Rights'}),
  R('GET', '/api/v1/research/market-simulation', {auth: 'public', summary: 'Seeded order-book simulation with assumed agents (SIMULATION prices only; never a market price); compare=1 adds an evidence-quality comparison (ticks up to 500 with compare)', tag: 'Research',
    query: ['seed', 'ticks', 'quality', 'discount_bps_per_point', 'min_quality', 'compare']}),
  R('POST', '/api/v1/credits', {auth: 'user', roles: ['SELLER'], command: 'SUBMIT_CREDIT_EVIDENCE', summary: 'Submit an activity record and synthetic evidence documents (EVIDENCE_SUBMITTED)', tag: 'Rights'}),
  R('POST', '/api/v1/credits/:id/evidence', {auth: 'user', roles: ['SELLER'], command: 'UPDATE_CREDIT_EVIDENCE', param: 'credit_id', summary: 'New version of one document; after verification the credit is disputed at once', tag: 'Rights'}),
  R('POST', '/api/v1/credits/:id/transitions', {auth: 'user', roles: ['SELLER', 'TRADER'], command: 'REQUEST_CREDIT_TRANSITION', param: 'credit_id', summary: 'Registrant or holder transition: quantify, request verification, issuance, listing, transfer or retirement', tag: 'Rights'}),
  R('POST', '/api/v1/credits/:id/decisions', {auth: 'user', roles: ['RISK_OFFICER', 'MARKET_ADMIN'], command: 'DECIDE_CREDIT_TRANSITION', param: 'credit_id', summary: 'Staff transition (verify, dispute, restore, invalidate; manual registry confirmation); two-person rules apply', tag: 'Rights'}),
  R('GET', '/api/v1/credit-registry', {auth: 'user', roles: ['MARKET_ADMIN', 'RISK_OFFICER', 'AUDITOR'], summary: 'Configured synthetic registries, requests, received events, reconciliations and findings', tag: 'Rights'}),
  R('POST', '/api/v1/credit-registry/reconciliations', {auth: 'user', roles: ['RISK_OFFICER', 'MARKET_ADMIN'], command: 'RECONCILE_CREDIT_REGISTRY', summary: 'Compare a registry statement with the internal records; differences dispute the credit and stop trading', tag: 'Rights'}),
  R('POST', '/api/v2/credit-registry/reconciliations', {auth: 'user', roles: ['RISK_OFFICER', 'MARKET_ADMIN'], command: 'RECONCILE_CREDIT_REGISTRY_V2', summary: 'Registry comparison v2: the statement carries its sequence number, fetch time and completeness. Stale or out-of-sequence statements are recorded only; partial ones clear nothing; findings are fingerprinted (first detected, continuing, resolved, recurred)', tag: 'Rights'}),
  R('GET', '/api/v2/credit-registry/finding-fingerprints', {auth: 'user', roles: ['MARKET_ADMIN', 'RISK_OFFICER', 'AUDITOR'], summary: 'Finding fingerprints with their episodes; nothing is deleted', tag: 'Rights', query: ['registry_id']}),
  R('POST', '/api/v1/internal/credit-registry-events', {auth: 'internal', command: 'INGEST_CREDIT_REGISTRY_EVENT', body: commandSchema('INGEST_CREDIT_REGISTRY_EVENT').properties.body,
    summary: 'Answer of a synthetic credit registry adapter, HMAC-signed (loopback only, not for users)', tag: 'Internal', internal: true}),
  R('POST', '/api/v1/admin/credit-registry/mock-step', {auth: 'user', roles: ['MARKET_ADMIN'], summary: 'Sandbox only: have the mock credit registry answer the open requests through the signed internal path', tag: 'Admin',
    body: {type: 'object', properties: {scenario: {type: 'object', properties: {request_id: S.id('CRR'), value: {type: 'string', pattern: '^(REJECT|QUANTITY:[0-9.]{1,20}|HOLDER:T-[A-Z0-9-]{1,40})$'}}}}}}),
  R('POST', '/api/v1/admin/credit-registry/reconcile-mock', {auth: 'user', roles: ['MARKET_ADMIN', 'RISK_OFFICER'], summary: 'Sandbox only: reconcile the internal records with the mock credit registry statement', tag: 'Admin'}),
  // Administration
  R('POST', '/api/v1/admin/feeds/fx', {auth: 'user', roles: ['MARKET_ADMIN'], command: 'SET_FX', summary: 'Set the USD/JPY assumption feed', tag: 'Admin'}),
  R('POST', '/api/v1/admin/rfqs/sweep', {auth: 'user', roles: ['MARKET_ADMIN'], command: 'SWEEP_EXPIRED_RFQS', summary: 'Close expired RFQs and quotes and release their reservations', tag: 'Admin'}),
  R('POST', '/api/v1/admin/registry/mock-retirement-decision', {auth: 'user', roles: ['MARKET_ADMIN'], summary: 'Sandbox only: have the synthetic registry confirm or reject a retirement request through the signed internal path', tag: 'Admin',
    body: {type: 'object', required: ['request_id', 'decision'], properties: {request_id: S.id('RRQ'), decision: {type: 'string', enum: ['CONFIRM', 'REJECT']}, reason: {type: 'string', maxLength: 500}}}}),
  R('POST', '/api/v1/admin/feeds/peg', {auth: 'user', roles: ['MARKET_ADMIN'], command: 'SET_PEG', summary: 'Set a simulated peg assumption', tag: 'Admin'}),
  R('POST', '/api/v1/admin/feeds/fx/confirm-anomaly', {auth: 'user', roles: ['MARKET_ADMIN'], command: 'CONFIRM_FX_ANOMALY', summary: 'Confirm an FX jump after review', tag: 'Admin'}),
  R('POST', '/api/v1/admin/funds/mint', {auth: 'user', roles: ['MARKET_ADMIN'], command: 'MINT_SIM_FUNDS', summary: 'Credit simulated sandbox funds (never real stablecoins)', tag: 'Admin'}),
  R('POST', '/api/v1/admin/market/halt', {auth: 'user', roles: ['MARKET_ADMIN'], command: 'HALT_MARKET', summary: 'Emergency market halt', tag: 'Admin'}),
  R('POST', '/api/v1/admin/market/resume', {auth: 'user', roles: ['MARKET_ADMIN'], command: 'RESUME_MARKET', summary: 'Resume after a halt', tag: 'Admin'}),
  R('POST', '/api/v1/admin/settlement/failure-injection', {auth: 'user', roles: ['MARKET_ADMIN'], command: 'SET_SETTLEMENT_FAILURE', summary: 'Inject simulated settlement failures (testing)', tag: 'Admin'}),
  R('POST', '/api/v1/admin/payouts/failure-injection', {auth: 'user', roles: ['MARKET_ADMIN'], command: 'SET_PAYOUT_FAILURE', summary: 'Inject simulated payout failures per rail (testing)', tag: 'Admin'}),
  R('POST', '/api/v1/admin/naft/relay-event', {auth: 'user', roles: ['MARKET_ADMIN'], summary: 'Relay one impact event from the loaded NaFT bundle through the signed internal path', tag: 'Admin',
    body: {type: 'object', required: ['bundle_event_id'], properties: {bundle_event_id: {type: 'string', maxLength: 60}}}}),
  R('GET', '/api/v1/admin/naft/node-delta-scenarios', {auth: 'user', roles: ['MARKET_ADMIN', 'RISK_OFFICER'], summary: 'Node-level change scenarios in the loaded NaFT node-delta bundle, with claim-level and ground-truth labels', tag: 'Admin'}),
  R('POST', '/api/v1/admin/naft/relay-node-delta', {auth: 'user', roles: ['MARKET_ADMIN'], summary: 'Relay one node-level scenario through the signed internal path', tag: 'Admin',
    body: {type: 'object', required: ['scenario_id'], properties: {scenario_id: {type: 'string', maxLength: 60}}}}),
  R('GET', '/api/v1/admin/signing-keys', {auth: 'user', roles: ['MARKET_ADMIN', 'RISK_OFFICER'], summary: 'Registered Ed25519 public keys for signed NaFT events (no private keys are held)', tag: 'Admin'}),
  R('POST', '/api/v1/admin/signing-keys', {auth: 'user', roles: ['MARKET_ADMIN'], command: 'REGISTER_SIGNING_KEY', summary: 'Register a public key with a proof of possession; afterwards unsigned events for its purpose are refused', tag: 'Admin'}),
  R('POST', '/api/v1/admin/signing-keys/:id/retire', {auth: 'user', roles: ['MARKET_ADMIN'], command: 'RETIRE_SIGNING_KEY', param: 'key_id', summary: 'Rotation: the key verifies only what it signed before retirement', tag: 'Admin'}),
  R('POST', '/api/v1/admin/signing-keys/:id/revoke', {auth: 'user', roles: ['MARKET_ADMIN', 'RISK_OFFICER'], command: 'REVOKE_SIGNING_KEY', param: 'key_id', summary: 'Suspected compromise: nothing signed with the key is accepted', tag: 'Admin'}),
  R('POST', '/api/v1/admin/signing-keys/certified', {auth: 'user', roles: ['MARKET_ADMIN'], command: 'REGISTER_CERTIFIED_SIGNING_KEY', summary: 'Register a key with a certificate signed by a trust anchor of its domain and a proof of possession bound to it', tag: 'Admin'}),
  R('POST', '/api/v1/admin/signing-keys/rotations', {auth: 'user', roles: ['MARKET_ADMIN'], command: 'ROTATE_SIGNING_KEY', summary: 'Rotate a key with an anchor certificate: the new key is added and the replaced key retired in one transaction', tag: 'Admin'}),
  R('GET', '/api/v1/trust/key-history', {auth: 'user', roles: ['MARKET_ADMIN', 'RISK_OFFICER', 'AUDITOR'], summary: 'Hash-chained key history derived from the audit log; pin the head to detect a rewrite', tag: 'Trust'}),
  R('GET', '/api/v1/trust/status', {auth: 'user', roles: ['MARKET_ADMIN', 'RISK_OFFICER', 'AUDITOR'], summary: 'Trust anchors, authorization policy, keys and time assurance (anchors taken from this response are not independent)', tag: 'Trust'}),
  R('GET', '/api/v1/trust/checkpoints', {auth: 'user', roles: ['MARKET_ADMIN', 'AUDITOR'], summary: 'Unsigned checkpoint statements of the journal, for a signer outside the market', tag: 'Trust'}),
  R('GET', '/api/v1/research/buyer-decision-scenarios', {auth: 'public', summary: 'Buyer decision support for eight synthetic scenarios (Buyer Verification v3 findings, missing material, questions and actions open to a person; never a decision)', tag: 'Research'}),
  R('GET', '/api/v1/research/continuum-summary', {auth: 'public', summary: 'Research Console: measured A–D comparison results (synthetic data, read-only; the market never acts on them)', tag: 'Research'}),
  R('GET', '/api/v1/admin/invariants', {auth: 'user', roles: ['MARKET_ADMIN', 'RISK_OFFICER'], summary: 'Ledger conservation, supply and audit chain check', tag: 'Admin'}),
  R('GET', '/api/v1/openapi.json', {auth: 'public', summary: 'This API description', tag: 'Meta'}),
  R('GET', '/api/v1/health', {auth: 'public', summary: 'Liveness', tag: 'Meta'})
]);

function toJsonSchema(s) {
  if (!s) return {type: 'object'};
  const out = {};
  for (const [k, v] of Object.entries(s)) {
    if (k === 'properties') out.properties = Object.fromEntries(Object.entries(v).map(([p, ps]) => [p, toJsonSchema(ps)]));
    else if (k === 'items') out.items = toJsonSchema(v);
    else out[k] = v;
  }
  if (out.type === 'object' && out.additionalProperties === undefined) out.additionalProperties = false;
  return out;
}
export function buildOpenApi() {
  const paths = {};
  for (const r of ROUTES) {
    const p = r.path.replace(/:([a-z_]+)/g, '{$1}'), op = {summary: r.summary, tags: [r.tag], operationId: r.method.toLowerCase() + r.path.replace(/[^A-Za-z0-9]+/g, '_')};
    const params = [...r.path.matchAll(/:([a-z_]+)/g)].map(m => ({name: m[1], in: 'path', required: true, schema: {type: 'string'}}));
    for (const q of r.query || []) params.push({name: q, in: 'query', required: false, schema: {type: 'string'}});
    if (r.command) params.push({name: 'Idempotency-Key', in: 'header', required: true, schema: {type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$'}});
    if (r.command && commandSecurity[r.command]?.kind === 'EXPOSURE') params.push({name: 'X-NaFT-Approval', in: 'header', required: false, schema: {type: 'string', pattern: '^SYN-APP-[A-Z0-9][A-Z0-9-]{0,63}$'}});
    if (r.auth === 'internal') params.push({name: 'X-NFTM-Timestamp', in: 'header', required: true, schema: {type: 'string'}}, {name: 'X-NFTM-Signature', in: 'header', required: true, schema: {type: 'string'}});
    if (params.length) op.parameters = params;
    let body = r.body || (r.command ? commandSchema(r.command) : null);
    if (body && r.param && body.properties) body = Object.assign({}, body, {required: (body.required || []).filter(x => x !== r.param), properties: Object.fromEntries(Object.entries(body.properties).filter(([k]) => k !== r.param))});
    if (body) op.requestBody = {required: true, content: {'application/json': {schema: toJsonSchema(body)}}};
    op.security = r.auth === 'user' ? [{sandboxSession: []}] : r.auth === 'internal' ? [{internalHmac: []}] : [];
    if (r.roles) op['x-roles'] = r.roles;
    if (r.internal) op['x-internal'] = true;
    op.responses = {200: {description: 'OK'}, 400: {description: 'Invalid input'}, 401: {description: 'Unauthenticated'}, 403: {description: 'Role or tenant blocked'}, 404: {description: 'Not found'},
      409: {description: 'Conflict (state, idempotency or fail-closed rule)'}, 422: {description: 'Verification failed'}, 429: {description: 'Rate limited'}};
    (paths[p] = paths[p] || {})[r.method.toLowerCase()] = op;
  }
  return {openapi: '3.1.0', info: {title: 'NaFT Market API (research sandbox)', version: '0.83.0',
    description: 'Evidence-backed environmental asset market sandbox with simulated settlement and simulated producer distribution. Synthetic assets, synthetic producers and SIM-USDC / SIM-JPYC / SIM-JPY only; no real value, no certified credits, no chain transactions, no bank connection.'},
    servers: [{url: 'http://127.0.0.1:8790'}], paths,
    components: {securitySchemes: {sandboxSession: {type: 'http', scheme: 'bearer', description: 'Token from POST /api/v1/session/demo-login (sandbox personas only)'},
      internalHmac: {type: 'apiKey', in: 'header', name: 'X-NFTM-Signature', description: 'hex HMAC-SHA256(secret, timestamp + "." + canonical JSON body); loopback only'}}}};
}
