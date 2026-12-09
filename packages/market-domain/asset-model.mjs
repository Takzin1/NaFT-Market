/**
 * Environmental asset domain model.
 *
 * A market asset is one SYNTHETIC lot in the NFTM synthetic registry. Its state is a set
 * of independent axes — research evidence, certification, registry issuance, legal rights,
 * retirement, market status and double-counting risk — and tradability is derived from all
 * of them. Registering a category never implies that a methodology is supported or that
 * anything is certified.
 */
export const CATEGORIES = Object.freeze({
  AGRI_CARBON: {ja: '農業由来カーボン', en: 'Agricultural carbon'},
  RICE_METHANE: {ja: '水田メタン削減', en: 'Rice paddy methane reduction'},
  BIOCHAR: {ja: 'バイオ炭', en: 'Biochar'},
  SOIL_CARBON: {ja: '土壌炭素', en: 'Soil carbon'},
  FOREST_REMOVAL: {ja: '森林吸収', en: 'Forest removal'},
  BLUE_CARBON: {ja: 'ブルーカーボン', en: 'Blue carbon'},
  OTHER_NATURE: {ja: 'その他の自然資本', en: 'Other natural capital'}
});
export const UNITS = Object.freeze({tCO2e: {ja: 'tCO2e（合成）'}, unit: {ja: '単位（合成）'}});

/** Independent state axes. Values outside these sets are refused. */
export const AXES = Object.freeze({
  certification_status: ['NOT_CERTIFIED'],                                   // the sandbox can never hold a certified asset
  registry_issuance_status: ['MOCK_ISSUED', 'MOCK_CANCELLED'],
  legal_rights_status: ['MOCK_RIGHTS_CONFIRMED', 'RIGHTS_EXPIRED', 'RIGHTS_DISPUTED'],
  retirement_status: ['ACTIVE', 'PARTIALLY_RETIRED', 'RETIRED'],
  evidence_status: ['VERIFIED_CURRENT', 'VERIFIED_WITH_ISSUES', 'STALE', 'REVOKED'],
  market_status: ['LISTABLE', 'SUSPENDED', 'DELISTED'],
  double_counting_risk: ['LOW_SYNTHETIC_UNIQUE', 'FLAGGED']
});
export const MARKET_REPRESENTATION = 'SYNTHETIC_SANDBOX_ASSET';

/** Derived; never stored as a free-standing flag. */
export function tradability(asset, {nowMs, marketHalted, evidence}) {
  const reasons = [];
  if (marketHalted) reasons.push('MARKET_HALTED');
  if (asset.market_status !== 'LISTABLE') reasons.push('MARKET_' + asset.market_status);
  if (asset.registry_issuance_status !== 'MOCK_ISSUED') reasons.push('REGISTRY_' + asset.registry_issuance_status);
  if (asset.legal_rights_status !== 'MOCK_RIGHTS_CONFIRMED') reasons.push('RIGHTS_' + asset.legal_rights_status);
  else if (asset.rights_expires_at_ms <= nowMs) reasons.push('RIGHTS_CONFIRMATION_EXPIRED');
  if (asset.retirement_status === 'RETIRED') reasons.push('RETIRED');
  if (asset.double_counting_risk !== 'LOW_SYNTHETIC_UNIQUE') reasons.push('DOUBLE_COUNTING_RISK');
  if (!evidence) reasons.push('EVIDENCE_PACKAGE_MISSING');
  else if (evidence.status !== 'CURRENT' || !evidence.eligible) reasons.push('EVIDENCE_' + (evidence.status !== 'CURRENT' ? evidence.status : 'NOT_ELIGIBLE'));
  if (asset.risk_flags.length) reasons.push('RISK_FLAGS');
  return {tradable: reasons.length === 0, reasons};
}
