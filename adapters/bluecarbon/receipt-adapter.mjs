/**
 * BlueCarbon Bridge v1 (`naft-edition-bridge-receipt/1`) — compatibility adapter.
 * Delegates to the unchanged src/naft-receipt-adapter.mjs; see the Evidence Gateway.
 */
export {inspectNaftReceipt, connectNaftToMockMarket} from '../../src/naft-receipt-adapter.mjs';
export {verifyBlueCarbonReceipt} from '../../packages/evidence-gateway/gateway.mjs';
