----------------------------- MODULE VeritasKeys -----------------------------
(***************************************************************************)
(* Research model of the signing keys of NaFT Market (PROJECT VERITAS     *)
(* Gate C, checked in Gate G): registration with or without a certificate *)
(* from a trust anchor, rotation, retirement, revocation, the market's    *)
(* check of a signature it receives, and a buyer who checks a package     *)
(* against a copy of the key history.                                      *)
(*                                                                         *)
(* Mapping to the implementation:                                          *)
(*   ks[k]    key status (packages/market-core/evidence-control-service.  *)
(*            mjs, trust-service.mjs): NEW (not registered), ACTIVE,      *)
(*            RETIRED (RETIRE_SIGNING_KEY, or ROTATE_SIGNING_KEY replaced *)
(*            it), REVOKED (REVOKE_SIGNING_KEY)                            *)
(*   how[k]   how the key was authorized: ROLE_ONLY (REGISTER_SIGNING_KEY, *)
(*            MARKET_ADMIN with a proof of possession) or CERTIFIED        *)
(*            (REGISTER_CERTIFIED_SIGNING_KEY or ROTATE_SIGNING_KEY, with *)
(*            a certificate of an anchor of the key domain)                *)
(*   cert     keys for which the anchor issued a certificate; the anchor  *)
(*            is configured outside the API and no command changes it      *)
(*   replaced keys replaced by a rotation                                  *)
(*   signedActive  keys whose holder signed something while the key was   *)
(*            active (an honest signature with a true claimed time)        *)
(*   last     the last step; for a signature presented to the market, the *)
(*            result of verifySignature (packages/evidence-gateway/        *)
(*            signed-transport.mjs): a revoked key is refused; a retired  *)
(*            key is accepted only for a claimed signing time before its   *)
(*            retirement                                                   *)
(*   snap     the copy of the key history a buyer holds (GET /api/v1/     *)
(*            trust/key-history at some earlier time)                      *)
(*                                                                         *)
(* Abstractions: one key domain and purpose, one anchor, no validity       *)
(* period, time is the order of the steps, and a signing time is either    *)
(* true or claimed before the retirement (backdated). A key can sign in    *)
(* any status after its registration: a stolen key keeps working for the  *)
(* thief. The package key of the API server (generated in memory, not in  *)
(* the key history) is not modelled.                                      *)
(*                                                                         *)
(* The model is finite: a result holds for the constants of the checked    *)
(* configuration only, and is not a proof about the code.                  *)
(* RoleOnly: whether REGISTER_SIGNING_KEY is available (TRUE as shipped). *)
(* Bugs: mutation names used to show that a property can fail.            *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, TLC

CONSTANTS Keys, RoleOnly, Bugs

Statuses == {"NEW", "ACTIVE", "RETIRED", "REVOKED"}
NONE == "NONE"
Other == [kind |-> "OTHER", key |-> NONE, made |-> NONE, back |-> FALSE, ok |-> FALSE, at |-> NONE]
VARIABLES ks, how, cert, replaced, signedActive, snap, last
vars == <<ks, how, cert, replaced, signedActive, snap, last>>

\* verifySignature: made = ACTIVE for a signature made while the key was active, LATER for one made after its
\* retirement or revocation; back = the signer claims a signing time before the retirement.
Accepts(k, made, back) ==
  \/ ks[k] = "ACTIVE"
  \/ ks[k] = "RETIRED" /\ (made = "ACTIVE" \/ back \/ "IGNORE_RETIREMENT_TIME" \in Bugs)
  \/ ks[k] = "REVOKED" /\ "ACCEPT_REVOKED" \in Bugs

Init == /\ ks = [k \in Keys |-> "NEW"] /\ how = [k \in Keys |-> NONE] /\ cert = {} /\ replaced = {}
        /\ signedActive = {} /\ snap = [k \in Keys |-> "NEW"] /\ last = Other

Step(ks2, how2, cert2, rep2, sa2, snap2) ==
  ks' = ks2 /\ how' = how2 /\ cert' = cert2 /\ replaced' = rep2 /\ signedActive' = sa2 /\ snap' = snap2 /\ last' = Other

\* The anchor certifies a new key (outside the market).
Certify(k) == ks[k] = "NEW" /\ k \notin cert /\ Step(ks, how, cert \cup {k}, replaced, signedActive, snap)
\* REGISTER_SIGNING_KEY: role only.
RegisterRoleOnly(k) == RoleOnly /\ ks[k] = "NEW"
                       /\ Step([ks EXCEPT ![k] = "ACTIVE"], [how EXCEPT ![k] = "ROLE_ONLY"], cert, replaced, signedActive, snap)
\* REGISTER_CERTIFIED_SIGNING_KEY. A registered key id is never registered again (SIGNING_KEY_ALREADY_REGISTERED).
RegisterCertified(k) == /\ \/ ks[k] = "NEW"
                           \/ "UNREVOKE" \in Bugs /\ ks[k] = "REVOKED"
                        /\ ("REGISTER_WITHOUT_CERT" \in Bugs \/ k \in cert)
                        /\ Step([ks EXCEPT ![k] = "ACTIVE"], [how EXCEPT ![k] = "CERTIFIED"], cert, replaced, signedActive, snap)
\* ROTATE_SIGNING_KEY: the new key and the retirement of the replaced one are one transaction.
Rotate(k, n) == /\ ks[k] = "ACTIVE" /\ ks[n] = "NEW" /\ k # n
                /\ ("REGISTER_WITHOUT_CERT" \in Bugs \/ n \in cert)
                /\ Step([ks EXCEPT ![k] = IF "ROTATE_KEEPS_OLD" \in Bugs THEN "ACTIVE" ELSE "RETIRED", ![n] = "ACTIVE"],
                        [how EXCEPT ![n] = "CERTIFIED"], cert, replaced \cup {k}, signedActive, snap)
Retire(k) == ks[k] = "ACTIVE" /\ Step([ks EXCEPT ![k] = "RETIRED"], how, cert, replaced, signedActive, snap)
Revoke(k) == ks[k] \in {"ACTIVE", "RETIRED"} /\ Step([ks EXCEPT ![k] = "REVOKED"], how, cert, replaced, signedActive, snap)
\* The key holder signs while the key is active.
Sign(k) == ks[k] = "ACTIVE" /\ Step(ks, how, cert, replaced, signedActive \cup {k}, snap)
\* A signature reaches the market: an earlier one made while the key was active, or one made now with a key that is
\* retired or revoked (by the holder or by someone who stole the key), with a true or a backdated claimed time.
Present(k, made, back) ==
  /\ \/ made = "ACTIVE" /\ k \in signedActive /\ ~back
     \/ made = "LATER" /\ ks[k] \in {"RETIRED", "REVOKED"}
  /\ last' = [kind |-> "PRESENT", key |-> k, made |-> made, back |-> back, ok |-> Accepts(k, made, back), at |-> ks[k]]
  /\ UNCHANGED <<ks, how, cert, replaced, signedActive, snap>>
\* The buyer fetches the key history.
Fetch == Step(ks, how, cert, replaced, signedActive, ks)

Next == \/ \E k \in Keys : Certify(k) \/ RegisterRoleOnly(k) \/ RegisterCertified(k) \/ Retire(k) \/ Revoke(k) \/ Sign(k)
        \/ \E k, n \in Keys : Rotate(k, n)
        \/ \E k \in Keys, m \in {"ACTIVE", "LATER"}, b \in BOOLEAN : Present(k, m, b)
        \/ Fetch
Spec == Init /\ [][Next]_vars
Bounded == TRUE

TypeOK == ks \in [Keys -> Statuses] /\ how \in [Keys -> {NONE, "ROLE_ONLY", "CERTIFIED"}] /\ cert \subseteq Keys
          /\ replaced \subseteq Keys /\ signedActive \subseteq Keys /\ snap \in [Keys -> Statuses]
\* Separation of duties: a key the history marks as certified has the anchor's certificate; the market cannot
\* certify a key itself.
CertifiedOnlyWithCertificate == \A k \in Keys : how[k] = "CERTIFIED" => k \in cert
\* A rotation retires the key it replaces.
RotationRetiresReplaced == \A k \in replaced : ks[k] # "ACTIVE"
\* No signature after key revocation: the market never accepts a signature by a revoked key.
NoAcceptanceByRevokedKey == last.kind = "PRESENT" /\ last.ok => last.at # "REVOKED"
\* A retired key is accepted only for a claimed signing time before its retirement.
NoAcceptanceAfterRetirement == last.kind = "PRESENT" /\ last.ok /\ last.at = "RETIRED" => last.made = "ACTIVE" \/ last.back
RevocationIsFinal == [][\A k \in Keys : ks[k] = "REVOKED" => ks'[k] = "REVOKED"]_vars
RetirementIsFinal == [][\A k \in Keys : ks[k] = "RETIRED" => ks'[k] \in {"RETIRED", "REVOKED"}]_vars

\* Stated limits (expected VIOLATED where the manifest says so):
\* (1) with REGISTER_SIGNING_KEY available, an active key may have no anchor certificate (PASS with RoleOnly = FALSE);
EveryActiveKeyCertified == \A k \in Keys : ks[k] = "ACTIVE" => how[k] = "CERTIFIED"
\* (2) the signing time is claimed: a retired key used after its retirement with a backdated time is accepted;
NoBackdatedAcceptance == last.kind = "PRESENT" /\ last.ok => ~last.back
\* (3) a buyer who checks a package with a copy of the key history fetched before a revocation sees the key as active.
NoPassAfterRevocationOnOldHistory == \A k \in signedActive : ks[k] = "REVOKED" => snap[k] # "ACTIVE"

\* Witnesses (expected VIOLATED): the states the properties speak about are reached.
WitnessNoRetiredKey == \A k \in Keys : ks[k] # "RETIRED"
WitnessNoOldSignatureAccepted == ~(last.kind = "PRESENT" /\ last.ok /\ last.at = "RETIRED" /\ last.made = "ACTIVE")
WitnessNoRevokedKeyRefused == ~(last.kind = "PRESENT" /\ ~last.ok /\ last.at = "REVOKED")
=============================================================================
