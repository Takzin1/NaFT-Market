"""Independent rational-number reference, no JS runtime or shared implementation."""
import json, sys
from fractions import Fraction

def rounded(v):
    sign = -1 if v < 0 else 1
    v = abs(v)
    return str(sign * ((2*v.numerator+v.denominator)//(2*v.denominator)))

def evaluate(row):
    q = Fraction(int(row["quantity_micro"]), 10**6)
    price = int(row["price_jpy_per_t"])
    probability = Fraction(row["probability_bps"],10000)
    retained = 1-Fraction(row["fee_bps"],10000)
    cost = int(row["cost_jpy"])
    effective = q*probability*retained
    boundary = Fraction(cost)/effective if effective else None
    return {"gross_jpy":rounded(q*price),
            "expected_net_jpy":rounded(effective*price-cost),
            "break_even_price_jpy_per_t":None if boundary is None else str(-(-boundary.numerator//boundary.denominator))}

if __name__ == "__main__":
    print(json.dumps([evaluate(row) for row in json.load(sys.stdin)]))
