#!/usr/bin/env python3
"""Builds the research notebooks in notebooks/ (six from Phase IV, one from PROJECT VERITAS Phase I) and, with --execute,
runs them so that the outputs are stored.

The notebooks use the Python standard library only. Their data comes from the market's own engines through
scripts/research/phase4-notebook-data.mjs, from the Python oracle in tests/oracle/, from the benchmark reports
in reports/benchmarks/ and, for notebook 07, from the committed VERITAS results, the judge demo and
scripts/research/veritas-poc-metrics.mjs. Writing the notebooks needs nbformat; executing them needs nbclient and ipykernel:

    python3 -m pip install nbformat nbclient ipykernel
    python3 scripts/research/build-notebooks.py --execute [--only 03]
"""
import argparse
import sys
from pathlib import Path

import nbformat
from nbformat.v4 import new_code_cell, new_markdown_cell, new_notebook

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "notebooks"

COMMON = r'''
import json, platform, statistics, subprocess, tempfile
from fractions import Fraction
from pathlib import Path

ROOT = next(p for p in [Path.cwd(), *Path.cwd().parents] if (p / 'package.json').is_file() and (p / 'packages').is_dir())

def run(*args):
    """Runs a command in the repository root and returns its standard output."""
    return subprocess.run(list(args), cwd=ROOT, check=True, capture_output=True, text=True).stdout

def data(topic, *extra):
    """JSON from scripts/research/phase4-notebook-data.mjs, which runs the market's own engines on synthetic data."""
    return json.loads(run('node', 'scripts/research/phase4-notebook-data.mjs', topic, *extra))

def show(rows, columns, title=None):
    """Prints a list of dicts as a fixed-width text table."""
    cells = [[str(c) for c in columns]] + [['' if r.get(c) is None else str(r.get(c)) for c in columns] for r in rows]
    width = [max(len(row[i]) for row in cells) for i in range(len(columns))]
    if title:
        print(title)
    for k, row in enumerate(cells):
        print('  '.join(v.ljust(width[i]) for i, v in enumerate(row)).rstrip())
        if k == 0:
            print('  '.join('-' * w for w in width))
    print()

def describe(values):
    v = [float(x) for x in values if x is not None]
    if not v:
        return {'n': 0, 'mean': None, 'sd': None, 'min': None, 'max': None}
    return {'n': len(v), 'mean': round(statistics.fmean(v), 2), 'sd': round(statistics.stdev(v), 2) if len(v) > 1 else None, 'min': min(v), 'max': max(v)}

def commit():
    try:
        return run('git', 'describe', '--always', '--dirty').strip()
    except Exception:
        return 'unknown (not a git checkout)'

print('Python', platform.python_version(), '| Node', run('node', '--version').strip(), '|', platform.system(), platform.machine(), '| repository', commit())
'''.strip()


def header(title, purpose, data, reproduce, boundary):
    return new_markdown_cell(f"# {title}\n\n{purpose}\n\n**Data.** {data}\n\n**Reproduce.** {reproduce}\n\n**Boundary.** {boundary}")


def nb01():
    return [
        header("01 dMRV quantification",
               "Research notebook of NaFT Market Phase IV. It shows how the quantification engine (`packages/quantification-engine/`) turns a declared activity record and "
               "synthetic evidence documents into a research estimate under a versioned methodology pack, follows one calculation formula by formula, and re-computes "
               "the cases with the independent Python oracle (`tests/oracle/quantification_oracle.py`), which shares no code with the engine.",
               "SYNTHETIC. Activities and documents come from `fixtures/carbon/`. The parameters of the research packs are placeholders marked `RESEARCH_ASSUMPTION`; "
               "the public-methodology pack `JCR-AG-005@3.1-reference` is `CONFIG_REQUIRED` because its adopted edition and coefficients are not confirmed. "
               "No number here is a measurement, a reduction achieved by a real field or a credit quantity.",
               "`node scripts/research/phase4-notebook-data.mjs quantification` gives the engine side (deterministic, no seed). Node 20 or later and Python 3.10 or later "
               "with the standard library only.",
               "A research estimate is not a credit, a certification, a registry entry or a market quantity."),
        new_code_cell(COMMON),
        new_markdown_cell("## Methodology registry\n\nEvery pack is versioned and hashed. Provenance separates a public methodology from the research protocol of this repository "
                          "and from synthetic test packs; the status says whether the engine may execute it."),
        new_code_cell(r'''
d = data('quantification')
show([{'pack': p['methodology_id'] + '@' + p['methodology_version'], 'provenance': p['provenance'], 'status': p['status'], 'source': p['source_kind'],
       'inputs': ', '.join(p['inputs']), 'formulas': len(p['formulas']), 'supersedes': p['supersedes']} for p in d['packs']],
     ['pack', 'provenance', 'status', 'source', 'inputs', 'formulas', 'supersedes'])
by_status = []
for p in d['packs']:
    counts = {}
    for x in p['parameters']:
        counts[x['status']] = counts.get(x['status'], 0) + 1
    by_status.append({'pack': p['methodology_id'] + '@' + p['methodology_version'], **counts})
show(by_status, ['pack', 'SOURCE_VERIFIED', 'RESEARCH_ASSUMPTION', 'SYNTHETIC', 'CONFIG_REQUIRED'], 'Parameters by status')
print('Parameters marked SOURCE_VERIFIED in the whole registry:', sum(r.get('SOURCE_VERIFIED', 0) for r in by_status))
jcr = next(p for p in d['packs'] if p['methodology_id'] == 'JCR-AG-005')
print('JCR-AG-005 source:', jcr['source_reference']['title'], '| document SHA-256', jcr['source_reference']['document_sha256'])
for x in jcr['parameters']:
    print('  ', x['name'], x['status'], '-', x['source'])
'''.strip()),
        new_markdown_cell("In this version of the registry no parameter is `SOURCE_VERIFIED`: the executable packs run on placeholders, and the only public methodology "
                          "cannot run until its coefficients are configured from the adopted edition. The results below therefore exercise the engine, not the climate effect "
                          "of any practice."),
        new_markdown_cell("## Results of the fixture activities"),
        new_code_cell(r'''
rows = []
for f in d['fixtures']:
    comp = f.get('components') or {}
    rows.append({'activity': f['activity_id'], 'methodology': f['methodology'], 'status': f['status'], 'gross': comp.get('gross_reductions', {}).get('display'),
                 'deduction': comp.get('uncertainty_deduction', {}).get('display'), 'u_rel': comp.get('uncertainty_deduction', {}).get('relative_half_width'),
                 'estimate (low)': f['quantity'], 'high': (f['range'] or {}).get('high'), 'unit': f['unit'], 'reasons': '; '.join(f['reasons'])[:60]})
show(rows, ['activity', 'methodology', 'status', 'gross', 'deduction', 'u_rel', 'estimate (low)', 'high', 'unit', 'reasons'])
# The reported estimate is the conservative lower bound gross x (1 - u); the high end is gross x (1 + u).
def floor_dec(x, places):
    m = x * 10 ** places
    return m.numerator // m.denominator
def ceil_dec(x, places):
    m = x * 10 ** places
    return -((-m.numerator) // m.denominator)
for f in d['fixtures']:
    if f['status'] != 'COMPUTED':
        continue
    gross = Fraction(f['components']['gross_reductions']['exact']); u = Fraction(f['components']['uncertainty_deduction']['relative_half_width'])
    low_ok = floor_dec(gross * (1 - u), 3) == round(Fraction(f['range']['low']) * 1000)
    high_ok = ceil_dec(gross * (1 + u), 3) == round(Fraction(f['range']['high']) * 1000)
    print(f"{f['activity_id']}: low = floor(gross*(1-u)) {low_ok}; high = ceil(gross*(1+u)) {high_ok}")
'''.strip()),
        new_markdown_cell("## One calculation, formula by formula (ACT-RICE-A1)\n\nThe trace lists each formula of the pack in evaluation order with its exact value "
                          "(a fraction) and the inputs, parameters and earlier formulas it reads. `dependencies` maps each input back to the evidence document that carries it."),
        new_code_cell(r'''
OPS = {'add': ' + ', 'sub': ' - ', 'mul': ' x ', 'div': ' / '}
def expr(e):
    if 'const' in e: return e['const']
    if 'input' in e: return e['input']
    if 'param' in e: return e['param']
    if 'ref' in e: return e['ref']
    args = [expr(a) for a in e['args']]
    if e['op'] in OPS: return '(' + OPS[e['op']].join(args) + ')'
    if e['op'] == 'max0': return 'max(0, ' + ', '.join(args) + ')'
    return e['op'] + '(' + ', '.join(args) + ')'
rice = next(f for f in d['fixtures'] if f['activity_id'] == 'ACT-RICE-A1')
pack = next(p for p in d['packs'] if p['methodology_id'] == 'NFTM-RES-RICE-WM' and p['methodology_version'] == '1')
show([{'formula': t['formula'], 'expression': expr(pack['formulas'][t['formula']]), 'exact': t['value'], 'decimal': round(float(Fraction(t['value'])), 6),
       'reads': ', '.join(t['reads']['inputs'] + t['reads']['params'] + t['reads']['refs'])} for t in rice['trace']],
     ['formula', 'expression', 'exact', 'decimal', 'reads'])
show([{'input': k, 'declared value': rice['inputs'].get(k, '(monitoring)'), 'evidence': ', '.join(v['evidence'])} for k, v in rice['dependencies']['inputs'].items()],
     ['input', 'declared value', 'evidence'], 'Inputs and the documents that carry them')
show([{'parameter': x['name'], 'value': x['value'], 'unit': x['unit'], 'status': x['status']} for x in pack['parameters']], ['parameter', 'value', 'unit', 'status'], 'Parameters')
print('monitoring', rice['monitoring'], '| result_hash', rice['result_hash'])
'''.strip()),
        new_markdown_cell("## Independent re-computation with the Python oracle\n\nThe oracle reads the same pack files and activity records and evaluates them with "
                          "`fractions.Fraction` and `datetime.date`. The cases are the fixtures and the sensitivity grids below; a case agrees when the status and the "
                          "rounded estimate are equal."),
        new_code_cell(r'''
import sys
sys.dont_write_bytecode = True  # no __pycache__ in the repository
sys.path.insert(0, str(ROOT / 'tests' / 'oracle'))
import quantification_oracle as oracle
packs = {(p['methodology_id'], p['methodology_version']): p for p in (json.loads(f.read_text()) for f in sorted((ROOT / 'config' / 'methodologies').glob('*.json')))}
fixtures = {a['activity_id']: a for a in json.loads((ROOT / 'fixtures' / 'carbon' / 'activities.synthetic.json').read_text())['activities']}
docs = json.loads((ROOT / 'fixtures' / 'carbon' / 'evidence.synthetic.json').read_text())['evidence']
def activity(aid, inputs=None, monitoring=None):
    a = fixtures[aid]
    return {'inputs': inputs or a['inputs'], 'monitoring': monitoring or a['monitoring'], 'evidence': [{'type': x['type']} for x in docs if x['activity_id'] == aid]}
cases = [(f['activity_id'], tuple(f['methodology'].split('@')), activity(f['activity_id']), f) for f in d['fixtures']]
base = fixtures['ACT-RICE-A1']
cases += [('area_ha=' + r['area_ha'], ('NFTM-RES-RICE-WM', '1'), activity('ACT-RICE-A1', {**base['inputs'], 'area_ha': r['area_ha']}), r) for r in d['sensitivity']['area']]
cases += [('period ' + r['start'] + '..' + r['end'], ('NFTM-RES-RICE-WM', '1'), activity('ACT-RICE-A1', monitoring={'start': r['start'], 'end': r['end']}), r) for r in d['sensitivity']['period']]
cases += [('v2 drainage_days=' + r['drainage_days'], ('NFTM-RES-RICE-WM', '2'), activity('ACT-RICE-A1', {**base['inputs'], 'drainage_days': r['drainage_days']}), r) for r in d['sensitivity']['drainage']]
rows, agree = [], 0
for label, ref, act, engine in cases:
    o = oracle.run(packs.get(ref), act)
    same = o['status'] == engine['status'] and o.get('quantity') == engine['quantity']
    agree += same
    rows.append({'case': label, 'engine status': engine['status'], 'oracle status': o['status'], 'engine estimate': engine['quantity'], 'oracle estimate': o.get('quantity'), 'agree': same})
show(rows, ['case', 'engine status', 'oracle status', 'engine estimate', 'oracle estimate', 'agree'])
print(f'{agree} of {len(cases)} cases agree')
'''.strip()),
        new_markdown_cell("## Sensitivity and methodology versions\n\nThe estimate of the rice research protocol is linear in the declared area and in the "
                          "monitoring days; version 2 adds `drainage_days` with a minimum, so a record without it is `MISSING_INPUT` and a record below the minimum is "
                          "`NOT_APPLICABLE`."),
        new_code_cell(r'''
area = d['sensitivity']['area']
ratios = [Fraction(r['exact']) / Fraction(r['area_ha']) for r in area if r['exact']]
print('estimate per declared hectare is constant across the grid:', len(set(ratios)) == 1, '| exact value', ratios[0])
show(area, ['area_ha', 'status', 'quantity', 'exact'], 'Declared area (ACT-RICE-A1, version 1)')
show(d['sensitivity']['period'], ['start', 'end', 'status', 'quantity', 'reasons'], 'Monitoring period (ACT-RICE-A1, version 1)')
show(d['sensitivity']['drainage'], ['drainage_days', 'status', 'quantity', 'reasons'], 'Drainage days under version 2 (ACT-RICE-A1)')
show([{'activity': v['activity_id'], 'v1': (v['v1']['status'], v['v1']['quantity']), 'v2 without drainage_days': v['v2_without_drainage_days']['status'],
       'v2 with drainage_days 7': (v['v2_with_drainage_days_7']['status'], v['v2_with_drainage_days_7']['quantity'])} for v in d['versions']],
     ['activity', 'v1', 'v2 without drainage_days', 'v2 with drainage_days 7'], 'The rice activities under both versions')
'''.strip()),
        new_markdown_cell("## What the engine returns instead of a number"),
        new_code_cell(r'''
show(d['edge_cases'], ['case', 'status', 'quantity', 'reasons'])
'''.strip()),
        new_markdown_cell("## Evidence binding and its limit\n\nDocuments are bound by SHA-256: changing one character of a document changes the evidence root "
                          "and the result hash. The engine does not read the declared values from the documents, so a document whose content disagrees with the "
                          "declared input changes the hash but not the estimate. Detecting that disagreement needs a person or a type-specific check, which this "
                          "version does not have."),
        new_code_cell(r'''
x = d['determinism']
print('same inputs give the same result hash:', x['same_inputs_same_result_hash'])
print('changed document', x['changed_document'], '| declared area_ha', x['declared_area_ha'])
print('result hash changes:', x['changed_result_hash'] != x['original_result_hash'], '| estimate before', x['original_quantity'], 'after', x['changed_quantity'])
'''.strip()),
        new_markdown_cell("## Limits\n\n- Every parameter of the executable packs is a placeholder; the estimates show the mechanics of the engine only.\n"
                          "- The oracle checks the arithmetic and the status rules against an independent implementation. It does not check that a pack "
                          "represents its methodology correctly; that needs the source document and a person.\n"
                          "- Evidence documents are bound by hash and type, not by content (previous section)."),
    ]


def nb02():
    return [
        header("02 Carbon valuation",
               "Research notebook of NaFT Market Phase IV. It applies the valuation engine (`packages/valuation-engine/`), V = Q x P with costs and risks as separate "
               "lines, to the research estimates of notebook 01, re-computes the lines exactly in Python, and shows the rules that keep the three price kinds apart.",
               "SYNTHETIC. Quantities are research estimates of synthetic activities. Prices are a SIMULATION price (VWAP of the seeded run `SIM-1`) and a MODEL_ESTIMATE "
               "that is a stated assumption (3000 JPY per tCO2e, model `NFTM-RES-ASSUMED-PRICE` version 1). The cost lines are assumptions of this notebook, not sourced. "
               "No MARKET_OBSERVED price exists in this repository, so the headline value stays missing.",
               "`node scripts/research/phase4-notebook-data.mjs valuation` (deterministic). Python 3.10 or later, standard library only.",
               "A research valuation is not an offer, a quote, a price on the sandbox market or an appraisal. A missing market price stays missing."),
        new_code_cell(COMMON),
        new_markdown_cell("## Headline, simulation line and model line\n\nThe engine values each price kind on its own line. Only a `MARKET_OBSERVED` price with a "
                          "pinned source fills the headline; with none, the headline is `null` with the reason `MARKET_PRICE_MISSING`, whatever the other lines say."),
        new_code_cell(r'''
v = data('valuation')
print('price kinds:', v['price_kinds'])
print('cost assumptions:', v['cost_assumptions'])
print('simulation observation:', v['simulation_observation'][0]['price_per_unit'], v['simulation_observation'][0]['currency'], v['simulation_observation'][0]['simulation'])
rows = []
for r in v['rows']:
    s, m = r['simulation_price']['by_kind'], r['model_price']['by_kind']
    rows.append({'activity': r['activity_id'], 'Q point': r['quantity']['point'], 'Q high': r['quantity']['high'], 'headline': r['simulation_price']['headline']['total_value'],
                 'reason': r['simulation_price']['headline'].get('reason'), 'SIM gross': s['gross_value']['point'], 'SIM costs': s['costs']['total'], 'SIM net': s['net_value']['point'],
                 'MODEL gross': m['gross_value']['point'], 'MODEL net': m['net_value']['point']})
show(rows, ['activity', 'Q point', 'Q high', 'headline', 'reason', 'SIM gross', 'SIM costs', 'SIM net', 'MODEL gross', 'MODEL net'])
print('headline is null in every row:', all(r['headline'] is None for r in rows))
'''.strip()),
        new_markdown_cell("## Exact re-computation of the simulation line\n\nValues are rounded down and costs rounded up, once, in the minor unit of the currency "
                          "(JPY has none). The check below recomputes gross value, each cost line and net value from the quantity, the price and the cost assumptions."),
        new_code_cell(r'''
def floor_int(x): return x.numerator // x.denominator
def ceil_int(x): return -((-x.numerator) // x.denominator)
c = {k: Fraction(val) for k, val in v['cost_assumptions'].items() if k != 'kind'}
P = Fraction(v['simulation_observation'][0]['price_per_unit'])
mismatch = 0
for r in v['rows']:
    Q, line = Fraction(r['quantity']['point']), r['simulation_price']['by_kind']
    gross = Q * P
    ver = c['verification_fixed'] + c['verification_per_unit'] * Q
    reg = c['registration_fixed'] + c['registration_per_unit'] * Q
    tx = c['transaction_rate'] * gross
    mine = {'gross': floor_int(gross), 'verification': ceil_int(ver), 'registration': ceil_int(reg), 'transaction': ceil_int(tx), 'total': ceil_int(ver + reg + tx), 'net': floor_int(gross - (ver + reg + tx))}
    engine = {'gross': int(line['gross_value']['point']), 'verification': int(line['costs']['verification']), 'registration': int(line['costs']['registration']),
              'transaction': int(line['costs']['transaction']), 'total': int(line['costs']['total']), 'net': int(line['net_value']['point'])}
    mismatch += mine != engine
    print(r['activity_id'], 'agrees' if mine == engine else ('DIFFERS', mine, engine))
print('rows that differ:', mismatch)
'''.strip()),
        new_markdown_cell("## Break-even quantity under the assumed costs\n\nWith fixed verification and registration costs, a small estimate has a negative net "
                          "value at any of these prices. The break-even quantity solves Q x P x (1 - rate) - fixed - Q x per-unit = 0. It depends entirely on the "
                          "assumed costs and prices."),
        new_code_cell(r'''
fixed = c['verification_fixed'] + c['registration_fixed']; per_unit = c['verification_per_unit'] + c['registration_per_unit']
for label, price in [('SIMULATION VWAP of SIM-1', P), ('MODEL_ESTIMATE assumption', Fraction(v['model_observation'][0]['price_per_unit']))]:
    q_star = fixed / (price * (1 - c['transaction_rate']) - per_unit)
    above = [r['activity_id'] for r in v['rows'] if Fraction(r['quantity']['point']) > q_star]
    print(f'{label}: price {price} JPY, break-even {float(q_star):.2f} tCO2e; estimates above it: {above}')
'''.strip()),
        new_markdown_cell("## Risk lines\n\nThe price volatility rate widens the price range; the liquidity discount cuts the point and low net values. Both apply only to "
                          "the line of the price kind they are given with."),
        new_code_cell(r'''
print('activity:', v['risk_activity'])
show([{'liquidity': x['liquidity_discount_rate'], 'volatility': x['price_volatility_rate'], 'price low': x['price']['low'], 'price high': x['price']['high'],
       'gross point': x['gross_value']['point'], 'discount': x['liquidity_discount'], 'net low': x['net_value']['low'], 'net point': x['net_value']['point'], 'net high': x['net_value']['high']}
      for x in v['risk']], ['liquidity', 'volatility', 'price low', 'price high', 'gross point', 'discount', 'net low', 'net point', 'net high'])
'''.strip()),
        new_markdown_cell("## Inputs the engine refuses"),
        new_code_cell(r'''
show(v['refusals'], ['case', 'refused', 'code'])
'''.strip()),
        new_markdown_cell("## Evidence quality index\n\nA research indicator with declared weights, shown next to a value. It is not applied to any price; notebook 03 "
                          "looks at an assumed buyer rule that does use it, inside the simulation only."),
        new_code_cell(r'''
print('weights:', v['quality_weights'])
show([{'case': q['case'], 'index': q['index'], **{k: x['points'] for k, x in q['components'].items()}} for q in v['quality']], ['case', 'index', 'completeness', 'integrity', 'attestation', 'reconciliation'])
'''.strip()),
        new_markdown_cell("## Limits\n\n- No observed market price is used or invented; the headline stays missing by design.\n"
                          "- The simulation price is the output of assumed behaviour rules (notebook 03) and the model price is a stated number. Neither is evidence of "
                          "what a credit would sell for.\n- The cost lines are assumptions of this notebook. Real verification and registration fees were not collected."),
    ]


def nb03():
    return [
        header("03 Market simulation",
               "Research notebook of NaFT Market Phase IV. It runs the seeded order-book simulation (`packages/market-simulation/`) over 20 seeds, checks that a run is "
               "exactly reproducible, and measures what the assumed buyer rules make of evidence quality: a discount per quality point and a minimum quality per buyer.",
               "SYNTHETIC SIMULATION. Agents, arrivals, reservation values and the reference price (3000 JPY, kind `ASSUMPTION_NOT_MARKET_DATA`) are assumptions in the "
               "config. Every price below is a SIMULATION price.",
               "`node scripts/research/phase4-notebook-data.mjs simulation --seeds 20`; seeds 1 to 20; `result_hash` pins each run. Python 3.10 or later, standard library only.",
               "The simulation answers what follows from its rules. It is not a forecast, a quote or a price on any market, and it shares no state with the sandbox market."),
        new_code_cell(COMMON),
        new_markdown_cell("## Assumptions"),
        new_code_cell(r'''
s = data('simulation', '--seeds', '20')
a = s['assumptions']
for k in ['ticks', 'reference_price', 'arrivals', 'order_size', 'valuation_noise_bps', 'markup_bps', 'order_ttl_ticks', 'quality', 'costs']:
    print(f'{k}: {a[k]}')
print('not modelled:', ', '.join(a['not_modelled']))
'''.strip()),
        new_markdown_cell("## 20 seeds at the default config (one lot, evidence quality 90)"),
        new_code_cell(r'''
base = s['base']
show([{'metric': m, **describe([r[m] for r in base])} for m in ['vwap', 'trades', 'volume_units', 'spread_bps', 'two_sided_share', 'buy_fill_ratio', 'sell_fill_ratio', 'volatility_bps_per_tick']],
     ['metric', 'n', 'mean', 'sd', 'min', 'max'])
ref = float(a['reference_price']['value'])
print('mean VWAP relative to the assumed reference price:', round(statistics.fmean(float(r['vwap']) for r in base) / ref - 1, 4))
print('a seed reproduces its run exactly:', s['repeat']['result_hash_first'] == s['repeat']['result_hash_second'], s['repeat']['result_hash_first'])
print('distinct result hashes over the seeds:', len({r['result_hash'] for r in base}))
'''.strip()),
        new_markdown_cell("## One run (seed 1)"),
        new_code_cell(r'''
path = s['path']
prices = [int(t['price']) for t in path['trades']]
print('trades', len(prices), '| first', prices[0], '| last', prices[-1], '| low', min(prices), '| high', max(prices))
show(path['trades'][:10], ['tick', 'price', 'quantity', 'aggressor'], 'First ten trades')
show(path['quotes'][:8], ['tick', 'bid', 'ask', 'bid_depth', 'ask_depth'], 'Quotes every tenth tick (first eight)')
'''.strip()),
        new_markdown_cell("## Evidence quality under the assumed discount rule\n\nEach buyer discounts its reservation value by 20 bps for every quality point below "
                          "100; the minimum-quality rule is off. Six qualities, the same 20 seeds each."),
        new_code_cell(r'''
q = s['quality_experiment']['rows']
show([{'quality': r['evidence_quality'], 'runs': r['runs'], 'VWAP n': r['vwap']['n'], 'VWAP mean': r['vwap']['mean'], 'VWAP sd': r['vwap']['sd'], 'trades mean': r['trades']['mean'],
       'spread bps mean': r['spread_bps']['mean'], 'buy fill mean': r['buy_fill_ratio']['mean']} for r in q],
     ['quality', 'runs', 'VWAP n', 'VWAP mean', 'VWAP sd', 'trades mean', 'spread bps mean', 'buy fill mean'])
pts = [(r['evidence_quality'], r['vwap']['mean']) for r in q if r['vwap']['n']]
slope, intercept = statistics.linear_regression([x for x, _ in pts], [y for _, y in pts])
assumed = ref * 20 / 10000
print(f'least-squares slope of mean VWAP on quality: {slope:.2f} JPY per point (qualities with trades: {[x for x, _ in pts]})')
print(f'the assumed buyer discount alone is {assumed:.2f} JPY per point of the reference price; the slope is {slope / assumed:.2f} of it')
print('qualities without any trade:', [r['evidence_quality'] for r in q if not r['vwap']['n']])
'''.strip()),
        new_markdown_cell("Sellers' asks do not depend on quality in this model, so the trade price moves by about half of the buyers' discount here. At "
                          "quality 20 no trade happened in any of the 20 runs: the discounted bids stayed below the asks. These are properties of the assumed rules, "
                          "not observations of a market."),
        new_markdown_cell("## Null control\n\nWith both buyer rules at zero, quality must have no effect: every metric except the quality label is the same."),
        new_code_cell(r'''
ctrl = s['null_control']['rows']
keys = [k for k in ctrl[0] if k not in ('evidence_quality', 'result_hashes')]
print('metrics identical across qualities', [r['evidence_quality'] for r in ctrl], ':', all(r[k] == ctrl[0][k] for r in ctrl for k in keys))
'''.strip()),
        new_markdown_cell("## Minimum quality drawn per buyer (30 to 90)"),
        new_code_cell(r'''
mq = s['minimum_quality']['rows']
show([{'quality': r['evidence_quality'], 'runs': r['runs'], 'buyers abstained (mean)': r['buyers_abstained']['mean'], 'trades (mean)': r['trades']['mean'], 'VWAP mean': r['vwap']['mean']} for r in mq],
     ['quality', 'runs', 'buyers abstained (mean)', 'trades (mean)', 'VWAP mean'])
show(s['two_lots'], ['evidence_quality', 'trades', 'volume_units', 'vwap', 'spread_bps', 'buy_fill_ratio'], 'Two lots in one run (seed 1): each lot has its own book and arrivals, drawn from one random stream')
'''.strip()),
        new_markdown_cell("## Limits\n\n- All behaviour is assumed: arrivals, reservation values, markups and the two quality rules. The model has no resale, learning, "
                          "market makers, delays or real buyers (`not_modelled`).\n- Across-seed standard deviations describe the simulation's own randomness, not "
                          "uncertainty about a market.\n- The sandbox market never uses these prices."),
    ]


def nb04():
    return [
        header("04 Transaction cost analysis",
               "Research notebook of NaFT Market Phase IV. It decomposes the trading costs the market simulation reports, the explicit costs (fees, the fixed "
               "settlement fee per trade, verification and registration per unit) and the implicit half-spread, and varies the assumed fee schedule, order sizes, "
               "markups and evidence quality.",
               "SYNTHETIC SIMULATION. Fees, settlement fees, verification and registration costs per unit are assumptions of the simulation config. No real fee schedule "
               "was collected.",
               "`node scripts/research/phase4-notebook-data.mjs costs --seeds 10`; seeds 1 to 10 for each case. Python 3.10 or later, standard library only.",
               "Simulation costs describe the assumed rules. They are not the costs of any exchange, registry or settlement service."),
        new_code_cell(COMMON),
        new_markdown_cell("## Costs by case (mean over 10 seeds)\n\nBasis points are of the notional. The explicit cost of a trade is the taker and maker fees "
                          "(each rounded up), the fixed settlement fee, and the verification and registration costs per unit; the implicit cost is half the quoted "
                          "spread before the trade."),
        new_code_cell(r'''
cst = data('costs', '--seeds', '10')
print('default cost assumptions:', cst['defaults'])
print(cst['note'])
cases = []
for name in dict.fromkeys(r['case'] for r in cst['rows']):
    rs = [r for r in cst['rows'] if r['case'] == name and r['trades']]
    cases.append({'case': name, 'runs with trades': len(rs), 'trades': describe([r['trades'] for r in rs])['mean'], 'VWAP': describe([r['vwap'] for r in rs])['mean'],
                  'explicit bps': describe([r['explicit_bps_of_notional'] for r in rs])['mean'], 'implicit bps': describe([r['implicit_bps_of_notional'] for r in rs])['mean'],
                  'explicit / unit': describe([r['explicit_per_unit'] for r in rs])['mean'], 'implicit / unit': describe([r['implicit_per_unit'] for r in rs])['mean'],
                  'spread bps': describe([r['spread_bps'] for r in rs])['mean']})
    cases[-1]['total bps'] = round(cases[-1]['explicit bps'] + cases[-1]['implicit bps'], 2) if rs else None
show(cases, ['case', 'runs with trades', 'trades', 'VWAP', 'explicit bps', 'implicit bps', 'total bps', 'explicit / unit', 'implicit / unit', 'spread bps'])
'''.strip()),
        new_markdown_cell("## Parts of the explicit cost\n\nAt the default config the explicit cost splits into the fees (30 + 10 bps), the settlement fee "
                          "(200 JPY per trade) and verification plus registration (70 JPY per unit). The settlement share falls as the average trade gets larger; the "
                          "per-unit part does not depend on the trade size."),
        new_code_cell(r'''
rows = []
for name in ['small orders (1 to 5 units)', 'defaults (taker 30 bps, maker 10 bps, settlement 200 JPY per trade)', 'large orders (20 to 100 units)']:
    rs = [r for r in cst['rows'] if r['case'] == name and r['trades']]
    for r in rs:
        notional = Fraction(r['notional'])
        r['settlement_bps'] = float(Fraction(r['trades'] * 200) / notional * 10000)
        r['per_unit_bps'] = float(Fraction(int(r['volume_units']) * 70) / notional * 10000)
        r['residual_bps'] = float(r['explicit_bps_of_notional']) - 40 - r['settlement_bps'] - r['per_unit_bps']
        r['units_per_trade'] = int(r['volume_units']) / r['trades']
    rows.append({'case': name, 'units per trade': describe([r['units_per_trade'] for r in rs])['mean'], 'fees bps': 40, 'settlement bps': describe([r['settlement_bps'] for r in rs])['mean'],
                 'per-unit bps': describe([r['per_unit_bps'] for r in rs])['mean'], 'explicit bps': describe([r['explicit_bps_of_notional'] for r in rs])['mean'],
                 'residual bps': describe([r['residual_bps'] for r in rs])['mean']})
show(rows, ['case', 'units per trade', 'fees bps', 'settlement bps', 'per-unit bps', 'explicit bps', 'residual bps'])
print('The residual is the rounding: fees are rounded up per trade, and the basis points of the notional are rounded up once per run.')
'''.strip()),
        new_markdown_cell("## Verification and registration per unit\n\nThe per-unit costs are part of `explicit_total`. Relative to the VWAP they are the largest "
                          "part of the explicit cost at the default config, so the assumed verification and registration fees matter more here than the exchange fees."),
        new_code_cell(r'''
per_unit = Fraction(cst['defaults']['verification_per_unit']) + Fraction(cst['defaults']['registration_per_unit'])
d0 = next(c for c in cases if c['case'].startswith('defaults'))
print(f"verification + registration per unit: {per_unit} JPY = {float(per_unit / Fraction(str(d0['VWAP'])) * 10000):.1f} bps of the mean default VWAP {d0['VWAP']}")
print(f"cost per unit at the defaults: explicit {d0['explicit / unit']} JPY (of which {per_unit} verification and registration) + implicit {d0['implicit / unit']} JPY")
'''.strip()),
        new_markdown_cell("## Limits\n\n- Every fee is an assumption; the cases show sensitivity to the assumptions, not the cost of trading credits.\n"
                          "- The implicit cost uses the quoted spread of the simulated book; with no market makers in the model, spreads come only from the assumed markups.\n"
                          "- Taxes, custody, registry account fees and the cost of reconciliation work are not modelled."),
    ]


def nb05():
    return [
        header("05 Incremental verification benchmark",
               "Research notebook of NaFT Market Phase IV. It reads the stored benchmark reports of the evidence DAG (`reports/benchmarks/carbon-dag-benchmarks.json`) and "
               "of the market path (`reports/benchmarks/phase4-market-benchmarks.json`), locates where differential re-verification stops being cheaper than a plain "
               "recomputation, and repeats a quick DAG run on the machine that executes the notebook.",
               "MEASURED on synthetic programs. Timings are wall-clock from `performance.now()` in one Node process; each report carries its environment block. The "
               "programs, documents and credits are synthetic (seed 42 for the DAG, seed 7 for the market path).",
               "`npm run bench:carbon` and `npm run bench:market` write the stored reports; this notebook runs `node --expose-gc scripts/bench/carbon-dag-bench.mjs --quick "
               "--sizes 1000` into a temporary file. Python 3.10 or later, standard library only.",
               "A speedup is the ratio of two medians measured on the same machine. Numbers from different machines are not comparable."),
        new_code_cell(COMMON),
        new_markdown_cell("## Stored DAG report: environment and full computation"),
        new_code_cell(r'''
dag = json.loads((ROOT / 'reports' / 'benchmarks' / 'carbon-dag-benchmarks.json').read_text())
print('environment:', dag['environment'])
print('repetitions:', dag['repetitions'], '| seed', dag['seed'], '| quick', dag['quick'])
show([{'activities': r['activities'], 'nodes': r['nodes'], 'evidence': r['evidence'], 'full DAG build p50 ms': r['full_dag_build']['p50_ms'],
       'plain quantify loop p50 ms': r['plain_quantify_loop']['p50_ms'], 'heap after build MB': round(r['heap_bytes_after_build'] / 2**20, 1) if r['heap_bytes_after_build'] else None}
      for r in dag['results']], ['activities', 'nodes', 'evidence', 'full DAG build p50 ms', 'plain quantify loop p50 ms', 'heap after build MB'])
'''.strip()),
        new_markdown_cell("## Differential scenarios\n\nOne row per change kind and program size. `equal` is the comparison of the differential state with a full "
                          "rebuild of the changed program."),
        new_code_cell(r'''
rows = []
for r in dag['results']:
    for x in r['differential']:
        rows.append({'activities': r['activities'], 'scenario': x['scenario'], 'p50 ms': x['p50_ms'], 'p95 ms': x['p95_ms'], 'p99 ms': x['p99_ms'], 'recomputed': x['recomputed_nodes_median'],
                     'share': x['recomputed_share_of_total'], 'x full build': x['ratio_full_dag_build_to_differential'], 'x plain loop': x['ratio_plain_quantify_loop_to_differential'], 'equal': x['state_equals_full_rebuild']})
show(rows, ['activities', 'scenario', 'p50 ms', 'p95 ms', 'p99 ms', 'recomputed', 'share', 'x full build', 'x plain loop', 'equal'])
print('every differential state equals a full rebuild:', all(r['equal'] for r in rows))
print('scenarios slower than the plain loop:', [(r['activities'], r['scenario'], r['x plain loop']) for r in rows if r['x plain loop'] < 1])
'''.strip()),
        new_markdown_cell("## Where the differential computation stops paying off\n\nThe sweep changes one document of a growing share of the activities in one batch. "
                          "The crossover is the share at which the differential run takes as long as the plain loop (ratio 1), interpolated linearly on a log scale between "
                          "the two grid points around it."),
        new_code_cell(r'''
import math
def crossover(sweep, key):
    pts = [(x['share_of_activities'], x[key]) for x in sweep]
    for (s0, r0), (s1, r1) in zip(pts, pts[1:]):
        if r0 >= 1 > r1:
            t = (math.log(r0) - 0) / (math.log(r0) - math.log(r1))
            return round(math.exp(math.log(s0) + t * (math.log(s1) - math.log(s0))), 3)
    return None
for r in dag['results']:
    show([{'share': x['share_of_activities'], 'activities changed': x['activities_changed'], 'p50 ms': x['p50_ms'], 'x full build': x['ratio_full_dag_build_to_differential'],
           'x plain loop': x['ratio_plain_quantify_loop_to_differential'], 'equal': x['state_equals_full_rebuild']} for x in r['sweep']],
         ['share', 'activities changed', 'p50 ms', 'x full build', 'x plain loop', 'equal'], f"{r['activities']} activities")
    vs_build = crossover(r['sweep'], 'ratio_full_dag_build_to_differential')
    print('  crossover against the plain loop at about', crossover(r['sweep'], 'ratio_plain_quantify_loop_to_differential'), 'of the activities;',
          'against the full DAG build', f'at about {vs_build}' if vs_build else 'not in the grid (the differential run is faster at every share)', '\n')
'''.strip()),
        new_markdown_cell("The differential computation is cheaper than recomputing everything when a small share of the evidence changes. It is not cheaper "
                          "for changes that touch a large share of the activities: in these runs the plain loop, which does no graph bookkeeping, is faster from about a "
                          "third to a half of the activities on, and for the methodology migration. Against a full rebuild of the DAG the differential run stays faster "
                          "at every share. The engine does not switch to the plain recomputation by itself."),
        new_markdown_cell("## Fresh quick run on this machine"),
        new_code_cell(r'''
with tempfile.TemporaryDirectory() as tmp:
    out = Path(tmp) / 'dag-quick.json'
    run('node', '--expose-gc', 'scripts/bench/carbon-dag-bench.mjs', '--quick', '--sizes', '1000', '--out', str(out))
    fresh = json.loads(out.read_text())
print('environment:', fresh['environment'])
f0, s0 = fresh['results'][0], next(r for r in dag['results'] if r['activities'] == 1000)
print('same program size and node count as the stored run:', f0['nodes'] == s0['nodes'], f0['nodes'])
show([{'scenario': a['scenario'], 'fresh p50 ms': a['p50_ms'], 'stored p50 ms': b['p50_ms'], 'fresh / stored': round(a['p50_ms'] / b['p50_ms'], 2), 'recomputed (fresh, stored)': (a['recomputed_nodes_median'], b['recomputed_nodes_median']),
       'equal': a['state_equals_full_rebuild']} for a, b in zip(f0['differential'], s0['differential'])], ['scenario', 'fresh p50 ms', 'stored p50 ms', 'fresh / stored', 'recomputed (fresh, stored)', 'equal'])
print('The node counts are medians over sampled changes; quick mode samples fewer changes, so a median can differ by a few nodes. The timings depend on the machine and its load.')
'''.strip()),
        new_markdown_cell("## Stored market-path report"),
        new_code_cell(r'''
mk = json.loads((ROOT / 'reports' / 'benchmarks' / 'phase4-market-benchmarks.json').read_text())
print('environment:', mk['environment'])
print('checks:', mk['checks'])
for runr in mk['rights_path']:
    show([{'step': x['step'], 'n': x['samples'], 'p50 ms': x['p50_ms'], 'p95 ms': x['p95_ms'], 'p99 ms': x['p99_ms'], 'first quarter p50': x['first_quarter_p50_ms'], 'last quarter p50': x['last_quarter_p50_ms']}
          for x in runr['steps']], ['step', 'n', 'p50 ms', 'p95 ms', 'p99 ms', 'first quarter p50', 'last quarter p50'],
         f"{runr['journal']}: {runr['credits_issued']} credits, {runr['journal_lines_per_credit']} journal lines per credit, "
         + (f"{runr['journal_bytes_per_credit']} journal bytes per credit" if runr['journal_bytes_per_credit'] else 'no disk'))
rec = mk['rights_path'][0]['reconcile']
slope, intercept = statistics.linear_regression([x['statement_entries'] for x in rec], [x['ms'] for x in rec])
print(f'reconciliation: {slope * 1000:.2f} microseconds per statement entry (least squares over {len(rec)} runs, single samples, entries {rec[0]["statement_entries"]} to {rec[-1]["statement_entries"]})')
pk = mk['package']
for p in pk['in_process']:
    print(f"package ({p['credits']}): build p50 {p['build']['p50_ms']} ms, sign p50 {p['sign']['p50_ms']} ms, verify p50 {p['verify_in_process']['p50_ms']} ms, {p['json_bytes_median']} bytes, verdicts {p['verdicts']}")
print(f"offline verifier as a process: p50 {pk['command_line']['verifier_process']['p50_ms']} ms; empty Node process p50 {pk['command_line']['empty_node_process']['p50_ms']} ms")
show([{'call': x['call'][:40], 'ticks': x['ticks'], 'p50 ms': x['p50_ms'], 'p95 ms': x['p95_ms'], 'allowed by route': x.get('allowed_by_route', True)} for x in mk['simulation']], ['call', 'ticks', 'p50 ms', 'p95 ms', 'allowed by route'])
show([{'request': x['request'], 'statuses': x['statuses'], 'p50 ms': x['p50_ms'], 'p95 ms': x['p95_ms'], 'bytes': x['response_bytes']} for x in mk['http']], ['request', 'statuses', 'p50 ms', 'p95 ms', 'bytes'])
'''.strip()),
        new_markdown_cell("## Limits\n\n- One machine and one Node process; no concurrency, no load test. P99 of a small sample is close to its maximum.\n"
                          "- The programs are synthetic and regular; real evidence graphs may have other shapes and change patterns.\n"
                          "- The MemoryJournal rows exclude disk; the FileJournal rows fsync every command on this machine's disk."),
    ]


def nb06():
    return [
        header("06 Rights state validation",
               "Research notebook of NaFT Market Phase IV. It checks the transition table of the rights model (`packages/rights-engine/rights-model.mjs`) as a graph, "
               "replays short scripted scenarios through `MarketService`, and runs ten seeded random walks over the rights commands with seven properties checked "
               "after every step (`scripts/research/rights-walk.mjs`).",
               "SYNTHETIC. Credits, documents, tenants and the credit registry are synthetic; the registry is the in-process mock. No real registry, right or holder "
               "is involved.",
               "`node scripts/research/phase4-notebook-data.mjs rights --seeds 10` (seeds 1 to 10, 1500 steps each); a single walk with "
               "`node scripts/research/rights-walk.mjs --seed 1`. Python 3.10 or later, standard library only.",
               "A state of a synthetic credit is an internal research record. Holding market units of a linked asset is not a legal right to a credit, and an "
               "internal state is not a registry entry."),
        new_code_cell(COMMON),
        new_markdown_cell("## The transition table as a graph"),
        new_code_cell(r'''
rt = data('rights', '--seeds', '10')
m = rt['model']
print('states:', m['states'])
print('terminal:', m['terminal_states'], '| registry-backed:', m['registry_states'])
show([{'transition': t['name'], 'from': ', '.join(t['from']) if len(t['from']) < 4 else f"{len(t['from'])} states", 'to': t['to'], 'by': t['by'], 'roles': ', '.join(t['roles'] or []),
       'approvals': t['approvals'], 'conditions': len(t['conditions'])} for t in m['transitions']], ['transition', 'from', 'to', 'by', 'roles', 'approvals', 'conditions'])
edges = {}
for t in m['transitions']:
    if t['to'] in ('PREVIOUS', 'SAME'):
        continue
    for f in (t['from'] or [None]):
        edges.setdefault(f, set()).add(t['to'])
def reach(start):
    seen, todo = set(), [start]
    while todo:
        s = todo.pop()
        for n in edges.get(s, ()):
            if n not in seen:
                seen.add(n); todo.append(n)
    return seen
print('every state is reachable from a submission:', set(m['states']) <= reach(None))
print('no transition leaves a terminal state:', not any(set(t['from']) & set(m['terminal_states']) for t in m['transitions']))
print('every non-terminal state can reach a terminal state:', all(reach(s) & set(m['terminal_states']) for s in m['states'] if s not in m['terminal_states']))
print('two-person transitions:', [t['name'] for t in m['transitions'] if t['approvals'] > 1])
print('transitions decided by a registry event:', [t['name'] for t in m['transitions'] if t['by'] == 'REGISTRY'])
'''.strip()),
        new_markdown_cell("## Scripted scenarios\n\nEach row is one command against one market with the mock registry, in order. The codes are those the API returns."),
        new_code_cell(r'''
show([{'scenario': r['scenario'], 'refused': r['refused'], 'result': r.get('code') or r.get('status') or r.get('state'),
       'detail': '; '.join(r.get('detail') or r.get('findings') or r.get('review_flags') or []) or r.get('dispute_code') or r.get('asset_market_status') or ''}
      for r in rt['scenarios']['rows']], ['scenario', 'refused', 'result', 'detail'])
print('market invariants after the scenarios:', rt['scenarios']['invariants_ok'], rt['scenarios']['problems'])
'''.strip()),
        new_markdown_cell("## Random walks\n\nThe walk picks seeded actions: submissions (including the same claim under new evidence ids), party and staff transitions "
                          "(mostly ones the table allows from the current state, sometimes any), evidence updates, mock registry answers and rejections, "
                          "reconciliations, and changes made on the registry side only. After every step it checks:\n\n"
                          "- P1: the market invariants hold;\n- P2: every credit is in one of the 12 states;\n- P3: every history chain verifies and follows the table;\n"
                          "- P4: no entry follows a terminal state;\n- P5: the holder changes only with CONFIRM_TRANSFER, the issued quantity only with CONFIRM_ISSUANCE;\n"
                          "- P6: no claim is issued twice;\n- P7: every refusal is a MarketError with a code."),
        new_code_cell(r'''
walks = rt['walks']
show([{'seed': w['seed'], 'steps': w['steps'], 'commands': w['commands_executed'], 'credits': w['credits'], 'accepted': sum(w['accepted_transitions'].values()),
       'refused': sum(w['refused_codes'].values()), 'violations': len(w['violations']), 'states not reached': len(w['states_not_reached']), 'transitions not reached': len(w['transitions_not_reached']),
       'open findings': sum(v for k, v in w['findings'].items() if k.endswith(':OPEN'))} for w in walks],
     ['seed', 'steps', 'commands', 'credits', 'accepted', 'refused', 'violations', 'states not reached', 'transitions not reached', 'open findings'])
print('violations over all walks:', sum(len(w['violations']) for w in walks))
reached = set().union(*(set(w['accepted_transitions']) for w in walks))
print('transitions never reached by any walk:', [t['name'] for t in m['transitions'] if t['name'] not in reached])
print('states never reached by any walk:', [s for s in m['states'] if not any(s in w['states_reached'] for w in walks)])
total = {}
for w in walks:
    for k, v in w['refused_codes'].items():
        total[k] = total.get(k, 0) + v
show([{'refusal code': k, 'count': v} for k, v in sorted(total.items(), key=lambda kv: -kv[1])], ['refusal code', 'count'], 'Refusals over all walks')
acc = {}
for w in walks:
    for k, v in w['accepted_transitions'].items():
        acc[k] = acc.get(k, 0) + v
show([{'transition': k, 'accepted': v} for k, v in sorted(acc.items(), key=lambda kv: -kv[1])], ['transition', 'accepted'], 'Accepted transitions over all walks')
'''.strip()),
        new_markdown_cell("Each reconciliation run opens a new finding for every difference that persists, so open findings accumulate while a registry-side change "
                          "stays in place; a matching run resolves all open findings of that credit. A finding of an invalidated credit stays open, because the "
                          "reconciliation skips invalidated credits."),
        new_markdown_cell("## Limits\n\n- A random walk is evidence, not a proof: it covers what its action list and seeds reach, and the coverage tables above show it.\n"
                          "- The properties are checked independently of the engine's own condition checks, but against the same transition table; an error in the table "
                          "itself would not be found here.\n- The registry is the in-process mock; a real registry's timing, partial answers and manual steps are not modelled."),
    ]


def nb07():
    return [
        header("07 VERITAS Phase I: buyer verification, re-verification and formal checks",
               "Research notebook of PROJECT VERITAS Phase I (Gate H). It reads the committed results of Gates D to G and repeats the checks that run in seconds: "
               "the buyer decision scenarios and their independent verification (`scripts/demo/veritas-judge-demo.mjs --check`), the PoC quantities on "
               "synthetic data (`scripts/research/veritas-poc-metrics.mjs`), the re-verification benchmarks of Gate E and the TLC results of Gate G.",
               "SYNTHETIC. Scenarios, packages, registries, keys and programs are synthetic; the registry is the in-process mock and the times are a simulated "
               "clock. The benchmark timings were MEASURED on one cloud machine on synthetic programs. The TLC results come from a jar whose authenticity is "
               "not confirmed. No buyer, seller, registry or verifier took part.",
               "`npm run demo:veritas:check`, `npm run research:veritas:poc`, `reports/benchmarks/veritas-reverification-benchmarks*.json`, "
               "`formal/results/veritas/unconfirmed-jar-1.7.4/`. Python 3.10 or later, standard library only.",
               "A status is a finding for a person, not a purchase decision, a certification, a registry holding or a legal right. Benchmark times are not "
               "production throughput. A finite model check is not a proof of the system's safety."),
        new_code_cell(COMMON),
        new_markdown_cell("## Buyer decision scenarios\n\nEight scenarios, eleven packages. Each row is what Buyer Verification v3 returned for one package and "
                          "the material the buyer gathered outside the market API. Market eligibility PASS needs all seven dimensions to pass and the record "
                          "to be listed; it is still not a decision."),
        new_code_cell(r'''
sc = json.loads((ROOT / 'reports/buyer-decision/buyer-decision-scenarios.json').read_text())
print('data_origin:', sc['data_origin'], '| real_market_validation:', sc['real_market_validation'], '| time:', sc['time_basis'])
DIMS = ['integrity', 'reproducibility', 'provenance', 'attestation', 'registry', 'rights', 'freshness']
rows = []
for s in sc['scenarios']:
    for it in s['items']:
        rows.append({'scenario': s['scenario_id'], **{d[:5]: it['dimensions'][d]['status'] for d in DIMS},
                     'eligibility': it['market_eligibility']['status'], 'review': it['human_review_required'],
                     'missing': len(it['missing_material']), 'questions': len(it['questions_for_a_person']), 'decision': it['decision']['status']})
show(rows, ['scenario', *[d[:5] for d in DIMS], 'eligibility', 'review', 'missing', 'questions', 'decision'])
counts = {}
for r in rows:
    counts[r['eligibility']] = counts.get(r['eligibility'], 0) + 1
print('market eligibility:', counts)
print('decisions recorded by the tool:', sum(1 for r in rows if r['decision'] != 'UNDECIDED'))
'''.strip()),
        new_markdown_cell("## Independent verification of the stored packages\n\nThe judge demo copies `tools/credit-verifier/` and `tools/trust-verifier/` "
                          "out of the repository, runs the version 3 command on every stored folder of `examples/veritas-buyer-packages/` in its own process, "
                          "requires the stored report, then rebuilds the data set and compares the files."),
        new_code_cell(r'''
print(run('node', 'scripts/demo/veritas-judge-demo.mjs', '--check', 'examples/veritas-buyer-packages'))
'''.strip()),
        new_markdown_cell("## PoC quantities on synthetic data\n\nThe protocol (`docs/veritas/CUSTOMER_POC_PROTOCOL.md`) names six quantities. The script computes "
                          "the ones that need no people; decision time stays planned. The machine time below is one run of the command, not a decision time."),
        new_code_cell(r'''
with tempfile.TemporaryDirectory() as d:
    out = Path(d) / 'poc.json'
    run('node', 'scripts/research/veritas-poc-metrics.mjs', '--out', str(out), '--runs', '3')
    poc = json.loads(out.read_text())
q = poc['quantities']
show([{'quantity': k, 'status': v['status']} for k, v in q.items()], ['quantity', 'status'])
me = q['missing_evidence']
print('missing material:', me['total'], 'pieces in', me['packages_with_missing_material'], 'of', me['packages'], 'packages;', me['by_material'])
print('S1 before gathering:', me['before_and_after_gathering']['before'], '| after:', me['before_and_after_gathering']['after'])
rw = q['rework']
print('questions for a person:', rw['questions_for_a_person'], rw['questions_by_dimension'])
rp = q['reproducibility']
print('two builds equal:', rp['two_builds_equal'], '| equal to the committed report:', rp['equal_to_committed_report'], '| copied command:', rp['copied_command_gives_stored_report'])
mt = q['decision_time']['machine_verification_time']
print('machine verification time per package (not a decision time): median', mt['median_of_medians_ms'], 'ms over', len(mt['per_package']), 'packages')
show(q['holds_not_needed']['partial_hold_scenario']['packages'], ['label', 'market_status', 'market_eligibility'], 'S2, a partial hold after an evidence correction')
'''.strip()),
        new_markdown_cell("## Re-verification benchmarks (Gate E)\n\nA is full recomputation and the reference; B the static dependency; C the node-level DAG; "
                          "D the adaptive method. Median time with input and output, in milliseconds. The rows include every condition where a method was "
                          "slower than A."),
        new_code_cell(r'''
cost = q['reverification_cost']['rows']
show([{'run': r['run'][:5], 'items': r['items'], 'change': r['change'].replace('mixed batch, ', '').replace(' of items', '').replace('rice research protocol ', ''),
       'A': r['A_ms'], 'B': r.get('B_ms'), 'C': r.get('C_ms'), 'D': r.get('D_ms'), 'D recomputed': r.get('D_recomputed'),
       'slower than A': ', '.join(x['method'] if isinstance(x, dict) else str(x) for x in r['slower_than_A']) or '-'} for r in cost],
     ['run', 'items', 'change', 'A', 'B', 'C', 'D', 'D recomputed', 'slower than A'])
hold = q['holds_not_needed']['rows']
show([{'run': r['run'][:5], 'items': r['items'], 'change': r['change'].replace('mixed batch, ', '').replace(' of items', '').replace('rice research protocol ', ''),
       'needed (median)': r['needed_holds_median'], 'B not needed': r.get('B_holds_not_needed_total'), 'C not needed': r.get('C_holds_not_needed_total'),
       'D not needed': r.get('D_holds_not_needed_total'), 'missed (B, C, D)': sum(r.get(k + '_missed_total') or 0 for k in 'BCD')} for r in hold],
     ['run', 'items', 'change', 'needed (median)', 'B not needed', 'C not needed', 'D not needed', 'missed (B, C, D)'], 'Holds not needed and holds missed (totals over the batches)')
'''.strip()),
        new_markdown_cell("## TLC results (Gate G)\n\nThe pinned jar is no longer published, and the runner refuses the jar the release serves now. These results come "
                          "from the v1.7.4 jar, whose authenticity is not confirmed; they are not counted as a formal verification success."),
        new_code_cell(r'''
for model in ('rights', 'keys'):
    s = json.loads((ROOT / f'formal/results/veritas/unconfirmed-jar-1.7.4/{model}/summary.json').read_text())
    print(s['spec'], '| jar', s['tla2tools']['version'], s['tla2tools']['sha256'][:12], '|', s['tla2tools']['authenticity'].split(':')[0])
    res = s['results']
    print(' ', sum(1 for r in res if r['matches_expectation']), 'of', len(res), 'checks as expected')
    show([{'check': r['name'], 'expected': r['expected'], 'outcome': r['outcome'], 'target': r['violated'] or r['target'] or '-', 'states': r.get('distinct_states') or r.get('states_generated')}
          for r in res if r['expected'] == 'PASS' or r['name'].startswith('limit')], ['check', 'expected', 'outcome', 'target', 'states'])
'''.strip()),
        new_markdown_cell("## Limits\n\n- Every scenario, package, registry and key is synthetic; the originals were copied from the market's own evidence store, and "
                          "the channel names are labels.\n- The PoC quantities that need people (decision time, real rework, whether two people decide the same) "
                          "are planned, not measured.\n- The benchmarks use synthetic programs and an assumed mix of changes on one machine; each 1,000,000-item "
                          "condition ran once, and C was not run above 100,000 items.\n- The TLC jar's authenticity is not confirmed, and a finite model check covers one configuration of "
                          "a model, not the implementation."),
    ]


NOTEBOOKS = {
    "01_dMRV_Quantification": nb01,
    "02_Carbon_Valuation": nb02,
    "03_Market_Simulation": nb03,
    "04_Transaction_Cost_Analysis": nb04,
    "05_Incremental_Verification_Benchmark": nb05,
    "06_Rights_State_Validation": nb06,
    "07_VERITAS_Phase_I": nb07,
}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--execute", action="store_true")
    ap.add_argument("--only", default=None, help="prefix of one notebook, e.g. 03")
    args = ap.parse_args()
    OUT.mkdir(exist_ok=True)
    for name, cells in NOTEBOOKS.items():
        if args.only and not name.startswith(args.only):
            continue
        nb = new_notebook(cells=cells(), metadata={
            "kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"},
            "language_info": {"name": "python"},
            "nftm": {"phase": "VERITAS Phase I" if name.startswith("07") else "IV", "generator": "scripts/research/build-notebooks.py"}})
        if args.execute:
            from nbclient import NotebookClient
            NotebookClient(nb, timeout=900, kernel_name="python3", resources={"metadata": {"path": str(OUT)}}, record_timing=False).execute()
        path = OUT / (name + ".ipynb")
        nbformat.write(nb, path)
        print("wrote", path.relative_to(ROOT), "(executed)" if args.execute else "")
    return 0


if __name__ == "__main__":
    sys.exit(main())
