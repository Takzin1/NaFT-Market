# Synthetic buyer packages (PROJECT VERITAS, Gate H)

Written by `node scripts/demo/veritas-judge-demo.mjs --out examples/veritas-buyer-packages`. Do not edit by hand.

Each folder holds one signed credit verification package from the eight synthetic buyer decision scenarios and the material
the buyer gathered for it, as plain files. `report.json` is the report of the version 3 command on those files.

To verify one folder with the offline command only, copy `tools/credit-verifier/` and `tools/trust-verifier/` anywhere,
then run, from the folder:

```
node <copy>/credit-verifier/verify-credit-package-v3.mjs package.json --trust trust.json --trust-bundle trust-bundle.json --registry-statement registry-statement.json --originals originals --originals-channel REGISTRANT_DIRECT --verification-statement verification-statement.txt --statement-channel VERIFIER_DIRECT --now 1795996860000 --out report.json
```

Every command is in `index.json`. The command exits with 1 when a dimension fails; that is expected for most folders.

`npm run demo:veritas:check` runs the command again on every stored folder, requires the stored report, rebuilds the data set and
compares the files. Every file except trust-bundle.json is the same on every rebuild. trust-bundle.json holds key authorization ids that the market draws at random; a rebuild writes other ids and hashes there, and the reports stay the same.

Synthetic scenarios. A status is not a purchase decision, a certification, a registry holding or a legal right; a person decides. The package keys are derived from public labels and protect nothing. The originals were copied from the market's own evidence store: the channel names are labels.
