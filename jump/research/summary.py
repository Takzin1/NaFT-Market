"""Median wall time and selection accuracy from saved independent-snapshot trials."""
import json
import sys
from statistics import median

data = json.load(open(sys.argv[1]))
print(data["node"], data["cpu"], data["seed"])
print("n event mode ms TP FP FN precision recall FP/unchanged RSS_MiB")
for n in data["sizes"]:
    for event in ("evidence", "field", "threshold", "factor"):
        for mode in ("full", "naive", "incremental", "semantic"):
            records = [r for r in data["rows"] if (r["n"], r["event"], r["mode"]) == (n, event, mode)]
            assert len(records) == data["runs"] and all(r["fn"] == 0 for r in records)
            r = records[0]
            print(n, event, mode, round(median(x["totalMs"] for x in records), 4),
                  r["tp"], r["fp"], r["fn"], round(r["precision"], 5), r["recall"],
                  round(r["fpRate"], 5) if r["fpRate"] is not None else "NA",
                  round(max(x["rss"] for x in records) / 2**20))
print("method changes/10, ms, visits")
for r in data["mixed"]:
    print(r["n"], r["mode"], r["methodEvents"], round(r["ms"], 3), r["visits"])
print("Assumed pooled NaFT net JPY per farmer")
for row in data["sensitivity"]:
    print(row["key"], row["value"], row["scenarios"][-1]["netAgriculturalBenefitJPY"])
