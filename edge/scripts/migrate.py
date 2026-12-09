"""Copy explicitly approved Git-tracked files; verify remote/local read-back before indexing."""
import argparse, hashlib, json, os, pathlib, re, subprocess, tempfile
ROOT = pathlib.Path(__file__).resolve().parents[2]
EDGE = ROOT / "edge"
BUCKET = "naft-research-staging"
DB = "naft-research-staging"
WRANGLER = ["npx", "--yes", "wrangler@4.50.0"]
MAX_BYTES = 1048576

def digest(data):
    return hashlib.sha256(data).hexdigest()

def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT)

def plan():
    snapshot = git("rev-parse","HEAD").decode().strip()
    policy = json.loads(git("show",snapshot+":edge/approved-datasets.json"))
    if policy["schema"] != "naft-edge-allowlist/1" or policy["rights"] != "SYNTHETIC_RESEARCH_ONLY":
        raise ValueError("INVALID_POLICY")
    paths = policy["paths"]
    if len(paths) != len(set(paths)) or len(paths)>100:
        raise ValueError("INVALID_ALLOWLIST")
    result = []
    for p in sorted(paths):
        if not re.fullmatch(r"(valuation/data|ieee/fixtures)/[a-zA-Z0-9_.-]+\.json",p):
            raise ValueError("UNSAFE_PATH")
        data = git("show",snapshot+":"+p)
        if len(data)>MAX_BYTES:
            raise ValueError("FILE_TOO_LARGE")
        json.loads(data)
        sha = digest(data)
        result.append(dict(snapshot=snapshot,dataset_path=p,sha256=sha,byte_count=len(data),
                           object_key="sha256/"+sha,rights=policy["rights"]))
    return result

def wrangler(args, config, remote):
    subprocess.run(WRANGLER+args+["--config",str(config),"--remote" if remote else "--local"],
                   cwd=EDGE,check=True)

def sql_literal(x):
    if isinstance(x,int): return str(x)
    return "'"+x.replace("'","''")+"'"

def migrate(rows, config, remote):
    wrangler(["d1","execute",DB,"--file",str(EDGE/"migrations/0001.sql")],config,remote)
    with tempfile.TemporaryDirectory() as temp:
        tmp=pathlib.Path(temp)
        for row in rows:
            data=git("show",row["snapshot"]+":"+row["dataset_path"])
            if digest(data)!=row["sha256"]: raise RuntimeError("SOURCE_CHANGED")
            src=tmp/"source"; received=tmp/"received"
            src.write_bytes(data)
            dest=BUCKET+"/"+row["object_key"]
            wrangler(["r2","object","put",dest,"--file",str(src)],config,remote)
            received.unlink(missing_ok=True)
            wrangler(["r2","object","get",dest,"--file",str(received)],config,remote)
            if digest(received.read_bytes())!=row["sha256"]: raise RuntimeError("READBACK_HASH_MISMATCH")
        # Publish the entire manifest only after every object has passed read-back.
        columns=["snapshot","dataset_path","sha256","byte_count","object_key","rights"]
        values=",\n".join("("+",".join(sql_literal(row[k]) for k in columns)+")" for row in rows)
        sql="INSERT INTO dataset_objects ("+",".join(columns)+") VALUES "+values+" ON CONFLICT(snapshot,dataset_path) DO NOTHING;"
        f=tmp/"index.sql"; f.write_text(sql)
        wrangler(["d1","execute",DB,"--file",str(f)],config,remote)

def main():
    p=argparse.ArgumentParser()
    p.add_argument("--apply-local",action="store_true")
    p.add_argument("--apply-remote",action="store_true")
    p.add_argument("--confirm-staging")
    p.add_argument("--config",type=pathlib.Path,default=EDGE/"wrangler.toml")
    a=p.parse_args()
    if a.apply_local and a.apply_remote: p.error("choose one mode")
    if a.apply_remote and (a.confirm_staging != BUCKET or a.config.resolve()==(EDGE/"wrangler.toml").resolve()):
        p.error("remote requires separate explicit staging config and --confirm-staging naft-research-staging")
    rows=plan()
    print(json.dumps({"mode":"remote" if a.apply_remote else "local" if a.apply_local else "dry-run","objects":rows},indent=2),flush=True)
    if a.apply_local or a.apply_remote:
        migrate(rows,a.config.resolve(),a.apply_remote)
        print("OBJECT_READBACK_VERIFIED; INDEX_INSERT_REQUEST_SUCCEEDED")

if __name__=="__main__": main()
