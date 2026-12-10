"""Local only: read back the exact approved pack via R2 and confirm D1 index and offline CLI parity."""
import hashlib, json, os, pathlib, subprocess, tempfile
ROOT=pathlib.Path(__file__).resolve().parents[1]
EDGE=ROOT/"edge"
PACK="valuation/data/buyer-pack.v1.json"
WR=["npx","--yes","wrangler@4.50.0"]
def wr(*args):
    return subprocess.check_output(WR+list(args)+["--local"],cwd=EDGE,env={**os.environ,"WRANGLER_SEND_METRICS":"false"})
def cli(path):
    return json.loads(subprocess.check_output(["node","buyer/cli.mjs",str(path)],cwd=ROOT))
def main():
    snapshot=subprocess.check_output(["git","rev-parse","HEAD"],cwd=ROOT,text=True).strip()
    data=(ROOT/PACK).read_bytes()
    digest=hashlib.sha256(data).hexdigest()
    query=f"SELECT sha256, byte_count, object_key, rights FROM dataset_objects WHERE snapshot='{snapshot}' AND dataset_path='{PACK}'"
    rows=json.loads(wr("d1","execute","naft-research-staging","--command",query,"--json"))
    assert len(rows)==1 and rows[0]["results"]==[{"sha256":digest,"byte_count":len(data),"object_key":"sha256/"+digest,"rights":"SYNTHETIC_RESEARCH_ONLY"}],rows
    with tempfile.TemporaryDirectory() as tmp:
        dest=pathlib.Path(tmp)/"pack.json"
        wr("r2","object","get","naft-research-staging/sha256/"+digest,"--file",str(dest))
        assert dest.read_bytes()==data,"R2 bytes differ"
        assert cli(dest)==cli(ROOT/PACK),"CLI mismatch"
    print("LOCAL_D1_INDEX_R2_BYTES_AND_CLI_MATCH")
if __name__=="__main__":main()
