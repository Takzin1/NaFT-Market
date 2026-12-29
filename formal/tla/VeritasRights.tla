---------------------------- MODULE VeritasRights ----------------------------
(***************************************************************************)
(* Research model of one synthetic credit record of NaFT Market (PROJECT   *)
(* VERITAS Gate G): its rights states, the synthetic registry that         *)
(* confirms issuance, transfer and retirement, registry statements that    *)
(* may be complete, partial or stale, evidence revocation and the evidence *)
(* epoch, two-person decisions bound to the record they were proposed on,  *)
(* market units and funds of the linked asset, and the journal replay.     *)
(*                                                                         *)
(* Mapping to the implementation (packages/rights-engine/rights-model.mjs, *)
(* packages/market-core/{rights-service,market-service,                    *)
(* evidence-control-service}.mjs):                                         *)
(*   s.st        record.state (the states after VERIFIED; the states       *)
(*               before it are abstracted to a verified record)            *)
(*   s.dfrom, s.lfrom  record.disputed_from, record.listed_from          *)
(*   s.holder    record.holder_tenant (registry-confirmed holder)          *)
(*   s.issued    the registry confirmed the issuance (record.registry)     *)
(*   s.pend      record.pending_registry_request; pend.done = the registry *)
(*               has answered and the answer is waiting at the relay       *)
(*   s.reg       the synthetic registry's own entry (mock-registries.mjs); *)
(*               reg.diff = the entry was changed outside the market       *)
(*               (alterEntry: another holder or another quantity)          *)
(*   s.ev        the registry answer the relay holds (INGEST_CREDIT_       *)
(*               REGISTRY_EVENT); s.applied the receivers of the transfer  *)
(*               answers already applied, which the relay may deliver      *)
(*               again (creditRegistryEvents, applied = true)              *)
(*   s.reconciled  record.registry.reconciled; s.finding an open disputing *)
(*               finding (openFindings); s.known (ghost) the market has    *)
(*               seen the outside change in a statement                    *)
(*   s.vcur      VERIFICATION_CURRENT (the verified result is current);    *)
(*               AMEND_EVIDENCE clears it, REFRESH_VERIFICATION sets it    *)
(*   s.evid      evidence of the linked asset: OK, REVOKED (a revocation   *)
(*               event bumped the eligibility epoch and held the asset),   *)
(*               SUCCESSOR (a verified successor package is linkable)      *)
(*   s.rq        an open reverification request; s.review a reviewer's     *)
(*               decision prepared at the current epoch (FRESH) or before  *)
(*               an epoch change (STALE): expected_epoch / assertEpoch     *)
(*   s.asset     asset.market_status: NONE (no linked asset), LISTABLE,    *)
(*               HELD                                                      *)
(*   s.units, s.cash  market units of the linked asset and the tenants'    *)
(*               simulated funds (double-entry ledger, one currency)       *)
(*   s.proposal  a pending two-person decision (RESTORE or INVALIDATE);    *)
(*               proposal.fresh = the record has not changed since it was  *)
(*               proposed (execution version 5 binds the approval to the   *)
(*               revision; version 4 did not: mutant STALE_APPROVAL)       *)
(*   s.decided   proposer and approver of every applied decision           *)
(*   log         the journal: one entry per command, with every input the  *)
(*               command depends on                                        *)
(*                                                                         *)
(* Each step is one MarketService.execute command, or one action of the    *)
(* environment (the registry, the evidence source). Abstractions: one      *)
(* credit, one registry, one currency; the record's revision is reduced to *)
(* proposal.fresh and the evidence epoch to review = FRESH or STALE; time  *)
(* is abstract; a statement covers this credit or not, and a stale         *)
(* statement shows an older state of the registry; findings stand for the  *)
(* fingerprinted findings of reconciliation version 2.                     *)
(*                                                                         *)
(* The model is finite: a result holds for the constants of the checked    *)
(* configuration only. It is not a proof about the code, which it reaches  *)
(* only through the mapping above and the tests listed in                  *)
(* docs/veritas/FORMAL_VERIFICATION_REPORT.md.                             *)
(*                                                                         *)
(* Bugs: mutation names used to show that a property can fail. The         *)
(* correct model uses Bugs = {}.                                           *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, Sequences, TLC

CONSTANTS Tenants, Staff, Registrant, Q, Price, InitCash, Bugs

ASSUME Registrant \in Tenants /\ Cardinality(Tenants) >= 2 /\ Cardinality(Staff) >= 2
ASSUME Q \in Nat \ {0} /\ Price \in Nat \ {0} /\ InitCash \in Nat

NONE == "NONE"
\* Empty values with the fields of the real ones, so that TLC compares records with records.
NoReq == [kind |-> NONE, to |-> NONE, from |-> NONE, done |-> FALSE]
NoAns == [kind |-> NONE, of |-> NONE, to |-> NONE]
NoProp == [what |-> NONE, by |-> NONE, fresh |-> FALSE]
Terminal == {"RETIRED", "INVALIDATED"}
Holding == {"ISSUED", "TRANSFERRED"}       \* a holder may list, transfer or retire from these
AfterVerification == {"VERIFIED", "ISSUANCE_PENDING", "ISSUED", "LISTED", "TRANSFER_PENDING", "TRANSFERRED", "DISPUTED"}
States == AfterVerification \cup Terminal

RECURSIVE SumOver(_, _)
SumOver(f, S) == IF S = {} THEN 0 ELSE LET t == CHOOSE x \in S : TRUE IN f[t] + SumOver(f, S \ {t})
Total(f) == SumOver(f, Tenants)

S0 == [st |-> "VERIFIED", dfrom |-> NONE, lfrom |-> NONE, holder |-> Registrant, issued |-> FALSE,
       reg |-> [st |-> "NONE", holder |-> NONE, diff |-> FALSE],
       ev |-> NoAns, applied |-> {}, pend |-> NoReq,
       reconciled |-> FALSE, finding |-> FALSE, known |-> FALSE,
       vcur |-> TRUE, evid |-> "OK", rq |-> FALSE, review |-> NONE,
       asset |-> NONE, units |-> [t \in Tenants |-> 0], cash |-> [t \in Tenants |-> InitCash],
       proposal |-> NoProp, decided |-> {}, drifted |-> FALSE]

VARIABLES s, log
vars == <<s, log>>
StateView == s       \* states are fingerprinted without the journal
Bounded == TRUE      \* the state space is finite without a bound (scripts/formal/run-tlc.mjs names a constraint)

(*************************************************************************)
(* Helpers                                                               *)
(*************************************************************************)
\* Any change of the credit record makes a pending two-person proposal stale (version 5: the revision moved).
Ch(r) == IF r.proposal.what = NONE THEN r ELSE [r EXCEPT !.proposal.fresh = FALSE]
\* An eligibility epoch change makes a prepared reverification decision stale.
Ep(r) == IF r.review = NONE THEN r ELSE [r EXCEPT !.review = "STALE"]
Hold(a) == IF a = "LISTABLE" THEN "HELD" ELSE a
\* disputeCredit: the record goes to DISPUTED and the linked asset is suspended.
Dispute(r) == IF r.st \in Terminal \cup {"DISPUTED"} THEN r
              ELSE Ch([r EXCEPT !.dfrom = r.st, !.st = "DISPUTED",
                        !.asset = IF "DISPUTE_KEEPS_TRADING" \in Bugs THEN r.asset ELSE Hold(r.asset)])
\* maybeResume: the asset trades again only when no hold remains.
Resumable(r) == r.st = "LISTED" /\ r.evid = "OK" /\ ~r.rq
\* What the market believes the registry shows.
MarketView(r) == IF ~r.issued THEN "NONE" ELSE IF r.st = "RETIRED" THEN "RETIRED" ELSE "ISSUED"
\* AWAITING_EVENT: the registry answered a pending request and the answer has not been applied (not disputing).
Awaiting(r) == r.pend.kind # NONE /\ r.pend.done
\* A disputing difference between the registry entry and the record.
Diff(r) == r.st # "INVALIDATED" /\
           (r.reg.diff \/ (~Awaiting(r) /\ (r.reg.st # MarketView(r) \/ (MarketView(r) = "ISSUED" /\ r.reg.holder # r.holder))))
\* What a statement shows for this credit: DIFF, MATCH or ABSENT (not covered).
Covered(c) == c.q = "FULL" \/ (c.q = "PARTIAL" /\ c.cov)
Observed(r, c) == IF c.q = "STALE" \/ ~Covered(c) THEN "ABSENT" ELSE IF Diff(r) THEN "DIFF" ELSE "MATCH"

\* The registry answer applies when it names the pending request and the record is in a state the transition leaves from.
Applicable(r, e) ==
  /\ r.pend.kind # NONE /\ r.pend.done
  /\ \/ e.kind = "ISSUED" /\ r.pend.kind = "ISSUE" /\ r.st = "ISSUANCE_PENDING"
     \/ e.kind = "TRANSFERRED" /\ r.pend.kind = "TRANSFER" /\ r.pend.to = e.to /\ r.st = "TRANSFER_PENDING"
     \/ e.kind = "RETIRED" /\ r.pend.kind = "RETIRE" /\ (r.st \in Holding \/ ("RETIRE_WHILE_LISTED" \in Bugs /\ r.st = "LISTED"))
     \/ e.kind = "REJECTED" /\ e.of = r.pend.kind /\ r.st \in {"ISSUANCE_PENDING", "TRANSFER_PENDING"} \cup Holding
ApplyAnswer(r, e) ==
  CASE e.kind = "ISSUED" -> Ch([r EXCEPT !.st = "ISSUED", !.issued = TRUE, !.holder = Registrant, !.reconciled = FALSE, !.pend = NoReq])
    [] e.kind = "TRANSFERRED" -> Ch([r EXCEPT !.st = "TRANSFERRED", !.holder = e.to, !.reconciled = FALSE, !.pend = NoReq])
    [] e.kind = "RETIRED" -> Ch([r EXCEPT !.st = "RETIRED", !.reconciled = FALSE, !.pend = NoReq])
    [] e.kind = "REJECTED" -> Ch([r EXCEPT !.st = r.pend.from, !.pend = NoReq])

(*************************************************************************)
(* Commands. Every input a command depends on is a field of its record,  *)
(* so the journal entry determines the step.                             *)
(*************************************************************************)
Simple == {"REQUEST_ISSUANCE", "DELIVER", "LIST", "UNLIST", "REQUEST_RETIREMENT", "DRIFT", "REGISTRY_FIX",
           "AMEND_EVIDENCE", "REFRESH_VERIFICATION", "DISPUTE", "REVOKE_EVIDENCE", "SUCCESSOR", "PREPARE_REVIEW", "DECIDE_RESUME"}
Cmds == {[kind |-> k] : k \in Simple}
   \cup {[kind |-> "REGISTRY_APPLY", ok |-> b] : b \in BOOLEAN}
   \cup {[kind |-> "TRADE", buyer |-> b, seller |-> x] : b \in Tenants, x \in Tenants}
   \cup {[kind |-> "REQUEST_TRANSFER", to |-> t] : t \in Tenants}
   \cup {[kind |-> "REDELIVER", to |-> t] : t \in Tenants}
   \cup {[kind |-> "RECONCILE", q |-> q, cov |-> v] : q \in {"FULL", "PARTIAL", "STALE"}, v \in BOOLEAN}
   \cup {[kind |-> "PROPOSE", what |-> w, by |-> p] : w \in {"RESTORE", "INVALIDATE"}, p \in Staff}
   \cup {[kind |-> "APPROVE", by |-> p] : p \in Staff}

Pre(r, c) ==
  CASE c.kind = "REQUEST_ISSUANCE" -> r.st = "VERIFIED" /\ r.vcur /\ r.evid = "OK" /\ ~r.issued
    \* The registry processes the pending request once; its answer waits at the relay.
    [] c.kind = "REGISTRY_APPLY" -> r.pend.kind # NONE /\ ~r.pend.done /\ r.ev.kind = NONE
    [] c.kind = "DELIVER" -> r.ev.kind # NONE
    [] c.kind = "REDELIVER" -> c.to \in r.applied /\ r.ev.kind = NONE
    [] c.kind = "LIST" -> /\ r.st \in Holding \/ ("RELIST_RETIRED" \in Bugs /\ r.st = "RETIRED")
                          /\ r.asset = NONE /\ r.evid = "OK" /\ ~r.rq /\ r.pend.kind = NONE
                          /\ ("LIST_UNRECONCILED" \in Bugs \/ (r.reconciled /\ ~r.finding))
    [] c.kind = "TRADE" -> /\ r.asset = "LISTABLE" /\ c.buyer # c.seller /\ r.units[c.seller] >= 1
                           /\ ("NO_FUNDS_CHECK" \in Bugs \/ r.cash[c.buyer] >= Price)
    \* ASSET_UNWOUND: every unit is back with the holder.
    [] c.kind = "UNLIST" -> r.st = "LISTED" /\ r.units[r.holder] = Q
    [] c.kind = "REQUEST_TRANSFER" -> r.st \in Holding /\ c.to # r.holder /\ r.evid = "OK" /\ r.reconciled /\ ~r.finding /\ r.pend.kind = NONE
    [] c.kind = "REQUEST_RETIREMENT" -> /\ r.st \in Holding \/ ("RETIRE_WHILE_LISTED" \in Bugs /\ r.st = "LISTED")
                                        /\ r.reconciled /\ ~r.finding /\ r.pend.kind = NONE
    [] c.kind = "DRIFT" -> r.reg.st = "ISSUED" /\ ~r.drifted
    [] c.kind = "REGISTRY_FIX" -> r.reg.diff
    [] c.kind = "RECONCILE" -> TRUE
    [] c.kind = "AMEND_EVIDENCE" -> r.st \in AfterVerification /\ r.vcur
    [] c.kind = "REFRESH_VERIFICATION" -> r.st = "DISPUTED" /\ ~r.vcur
    [] c.kind = "DISPUTE" -> r.st \notin Terminal \cup {"DISPUTED"}
    [] c.kind = "REVOKE_EVIDENCE" -> r.evid \in {"OK", "SUCCESSOR"}
    [] c.kind = "SUCCESSOR" -> r.evid = "REVOKED"
    [] c.kind = "PREPARE_REVIEW" -> r.rq /\ r.review # "FRESH"
    [] c.kind = "DECIDE_RESUME" -> /\ r.rq
                                   /\ IF "NO_EPOCH_FENCE" \in Bugs THEN r.review # NONE ELSE r.review = "FRESH"
                                   /\ IF "RESUME_ON_REVOKED" \in Bugs THEN TRUE ELSE r.evid = "SUCCESSOR"
    [] c.kind = "PROPOSE" -> r.st = "DISPUTED" /\ (r.proposal.what = NONE \/ ~r.proposal.fresh)
    [] c.kind = "APPROVE" -> /\ r.st = "DISPUTED" /\ r.proposal.what # NONE
                             /\ ("SELF_APPROVAL" \in Bugs \/ c.by # r.proposal.by)
                             /\ ("STALE_APPROVAL" \in Bugs \/ r.proposal.fresh)
                             /\ (r.proposal.what = "RESTORE" => r.vcur /\ ~r.finding)

Apply(r, c) ==
  CASE c.kind = "REQUEST_ISSUANCE" -> Ch([r EXCEPT !.st = "ISSUANCE_PENDING", !.pend = [kind |-> "ISSUE", to |-> NONE, from |-> "VERIFIED", done |-> FALSE]])
    [] c.kind = "REGISTRY_APPLY" ->
         LET p == r.pend
             reg2 == CASE ~c.ok -> r.reg
                       [] p.kind = "ISSUE" -> [st |-> "ISSUED", holder |-> Registrant, diff |-> FALSE]
                       [] p.kind = "TRANSFER" -> [r.reg EXCEPT !.holder = p.to]
                       [] p.kind = "RETIRE" -> [r.reg EXCEPT !.st = "RETIRED"]
             ans == IF ~c.ok THEN [kind |-> "REJECTED", of |-> p.kind, to |-> NONE]
                    ELSE CASE p.kind = "ISSUE" -> [kind |-> "ISSUED", of |-> p.kind, to |-> Registrant]
                           [] p.kind = "TRANSFER" -> [kind |-> "TRANSFERRED", of |-> p.kind, to |-> p.to]
                           [] p.kind = "RETIRE" -> [kind |-> "RETIRED", of |-> p.kind, to |-> NONE]
         IN [r EXCEPT !.reg = reg2, !.ev = ans, !.pend.done = TRUE]
    \* The relay delivers the answer. A refused answer opens a finding and disputes the record once; the relay keeps it.
    [] c.kind = "DELIVER" ->
         IF Applicable(r, r.ev) THEN [ApplyAnswer(r, r.ev) EXCEPT !.ev = NoAns, !.applied = IF r.ev.kind = "TRANSFERRED" THEN @ \cup {r.ev.to} ELSE @]
         ELSE IF r.finding THEN r ELSE Dispute([r EXCEPT !.finding = TRUE])
    \* A duplicate of an applied answer is ignored (DUPLICATE_EVENT_IGNORED). The mutant applies it again.
    [] c.kind = "REDELIVER" -> IF "DUPLICATE_EVENT_APPLIED" \in Bugs THEN Ch([r EXCEPT !.holder = c.to]) ELSE r
    [] c.kind = "LIST" -> Ch([r EXCEPT !.lfrom = r.st, !.st = "LISTED", !.asset = "LISTABLE",
                             !.units = [t \in Tenants |-> IF t = r.holder THEN Q ELSE 0]])
    [] c.kind = "TRADE" -> [r EXCEPT !.units[c.seller] = @ - 1,
                                     !.units[c.buyer] = @ + (IF "MINT_ON_TRADE" \in Bugs THEN 2 ELSE 1),
                                     !.cash[c.buyer] = @ - Price, !.cash[c.seller] = @ + Price]
    [] c.kind = "UNLIST" -> Ch([r EXCEPT !.st = r.lfrom, !.lfrom = NONE, !.asset = NONE, !.units = [t \in Tenants |-> 0]])
    [] c.kind = "REQUEST_TRANSFER" -> Ch([r EXCEPT !.st = "TRANSFER_PENDING", !.pend = [kind |-> "TRANSFER", to |-> c.to, from |-> r.st, done |-> FALSE]])
    [] c.kind = "REQUEST_RETIREMENT" -> Ch([r EXCEPT !.pend = [kind |-> "RETIRE", to |-> NONE, from |-> r.st, done |-> FALSE]])
    [] c.kind = "DRIFT" -> [r EXCEPT !.reg.diff = TRUE, !.drifted = TRUE]
    [] c.kind = "REGISTRY_FIX" -> [r EXCEPT !.reg.diff = FALSE]
    [] c.kind = "RECONCILE" ->
         LET o == Observed(r, c)
             \* Mutants: a stale statement applied as complete (it predates the outside change and shows no difference),
             \* an entry the statement did not cover read as a match, or read as a difference.
             asMatch == (c.q = "FULL" /\ o = "MATCH") \/ ("STALE_APPLIES" \in Bugs /\ c.q = "STALE")
                        \/ ("UNKNOWN_AS_MATCH" \in Bugs /\ c.q = "PARTIAL" /\ o = "ABSENT")
             asDiff == o = "DIFF" \/ ("UNKNOWN_AS_FAIL" \in Bugs /\ c.q = "PARTIAL" /\ o = "ABSENT")
         IN IF asDiff THEN
              LET r1 == [r EXCEPT !.finding = TRUE, !.known = r.known \/ o = "DIFF"]
              IN IF r.st \notin Terminal \cup {"DISPUTED"} THEN Dispute(r1)
                 ELSE IF r.reconciled THEN Ch([r1 EXCEPT !.reconciled = FALSE]) ELSE r1
            ELSE IF asMatch THEN
              \* The ghost is cleared only by a complete statement that really shows no difference.
              LET r1 == [r EXCEPT !.reconciled = TRUE, !.finding = FALSE, !.known = IF c.q = "FULL" /\ o = "MATCH" THEN FALSE ELSE r.known]
              IN IF r.reconciled /\ ~r.finding THEN r1 ELSE Ch(r1)
            ELSE r
    \* After verification an evidence correction keeps the state and the market disputes the record at once.
    [] c.kind = "AMEND_EVIDENCE" -> Dispute(Ch([r EXCEPT !.vcur = FALSE]))
    [] c.kind = "REFRESH_VERIFICATION" -> Ch([r EXCEPT !.vcur = TRUE])
    [] c.kind = "DISPUTE" -> Dispute(r)
    [] c.kind = "REVOKE_EVIDENCE" -> Ep([r EXCEPT !.evid = "REVOKED", !.rq = TRUE, !.asset = Hold(r.asset)])
    [] c.kind = "SUCCESSOR" -> [r EXCEPT !.evid = "SUCCESSOR"]
    [] c.kind = "PREPARE_REVIEW" -> [r EXCEPT !.review = "FRESH"]
    [] c.kind = "DECIDE_RESUME" ->
         LET r1 == [r EXCEPT !.evid = IF r.evid = "SUCCESSOR" THEN "OK" ELSE r.evid, !.rq = FALSE, !.review = NONE]
             ok == CASE "RESUME_ON_REVOKED" \in Bugs -> r1.st = "LISTED" /\ ~r1.rq
                     [] "RESUME_IGNORES_DISPUTE" \in Bugs -> r1.evid = "OK" /\ ~r1.rq
                     [] OTHER -> Resumable(r1)
         IN Ep([r1 EXCEPT !.asset = IF r1.asset = "HELD" /\ ok THEN "LISTABLE" ELSE r1.asset])
    [] c.kind = "PROPOSE" -> [r EXCEPT !.proposal = [what |-> c.what, by |-> c.by, fresh |-> TRUE]]
    [] c.kind = "APPROVE" ->
         LET d == [r EXCEPT !.decided = @ \cup {[by |-> r.proposal.by, ok |-> c.by]}, !.proposal = NoProp]
         IN IF r.proposal.what = "INVALIDATE" THEN [d EXCEPT !.st = "INVALIDATED", !.dfrom = NONE]
            ELSE LET r1 == [d EXCEPT !.st = r.dfrom, !.dfrom = NONE]
                 IN [r1 EXCEPT !.asset = IF r1.asset = "HELD" /\ Resumable(r1) THEN "LISTABLE" ELSE r1.asset]

\* The journal entry. Mutant UNRECORDED_INPUT leaves out the registry's answer (accepted or rejected); replay then
\* reads every answer as accepted. (Leaving out the kind of a statement changes nothing here: a partial or stale
\* statement either changes nothing or has the effect a complete one has.)
Logged(c) == IF "UNRECORDED_INPUT" \in Bugs /\ c.kind = "REGISTRY_APPLY" THEN [c EXCEPT !.ok = TRUE] ELSE c

Init == s = S0 /\ log = <<>>
Next == \E c \in Cmds : Pre(s, c) /\ s' = Apply(s, c) /\ log' = Append(log, Logged(c))
Spec == Init /\ [][Next]_vars

\* Replay applies the journal entries from the initial state; every entry must be accepted again.
RECURSIVE Replay(_, _)
Replay(r, l) == IF l = <<>> THEN r ELSE IF Pre(r, Head(l)) THEN Replay(Apply(r, Head(l)), Tail(l)) ELSE "REFUSED"

(*************************************************************************)
(* Properties                                                            *)
(*************************************************************************)
TypeOK == /\ s.st \in States /\ s.holder \in Tenants /\ s.asset \in {NONE, "LISTABLE", "HELD"}
          /\ s.evid \in {"OK", "REVOKED", "SUCCESSOR"} /\ s.review \in {NONE, "FRESH", "STALE"}
          /\ \A t \in Tenants : s.units[t] \in Int /\ s.cash[t] \in Int
\* Ledger balance: the funds of all tenants are constant and never negative.
FundsConserved == Total(s.cash) = Cardinality(Tenants) * InitCash /\ \A t \in Tenants : s.cash[t] >= 0
\* Quantity conservation: the linked asset has exactly the units it was listed with, none negative.
UnitsConserved == Total(s.units) = (IF s.asset = NONE THEN 0 ELSE Q) /\ \A t \in Tenants : s.units[t] >= 0
\* INVALID_CREDIT_TRADABLE: a disputed, invalidated or retired record never has a tradable asset.
DisputedNotTradable == s.st \in Terminal \cup {"DISPUTED"} => s.asset # "LISTABLE"
\* The asset trades only while the record is listed, reconciled and without an open finding.
TradableOnlyWhenListed == s.asset = "LISTABLE" => s.st = "LISTED" /\ s.reconciled /\ ~s.finding
\* No resume on revoked evidence.
NoTradeOnRevokedEvidence == s.asset = "LISTABLE" => s.evid = "OK" /\ ~s.rq
\* A difference the market has seen in a statement is never traded on while the registry still shows it.
KnownDifferenceNeverTraded == s.known /\ s.reg.diff => s.asset # "LISTABLE"
\* No re-transfer or trading after retirement.
RetiredIsClosed == s.st = "RETIRED" => s.asset = NONE /\ Total(s.units) = 0 /\ s.pend.kind = NONE
\* No double transfer: unless the registry entry was changed outside the market or an answer is waiting,
\* the market's holder and retirement are the registry's.
MarketFollowsRegistry == (s.issued /\ ~s.reg.diff /\ ~Awaiting(s) /\ s.st # "INVALIDATED")
                           => s.reg.holder = s.holder /\ ((s.reg.st = "RETIRED") <=> (s.st = "RETIRED"))
\* Separation of duties: every two-person decision had a proposer and a different approver.
TwoPerson == \A d \in s.decided : d.by # d.ok
\* Replay determinism: the journal, replayed from the initial state, gives the current state. States are fingerprinted
\* without the journal (StateView), so TLC checks this on the first path it finds to each state.
ReplayMatches == Replay(S0, log) = s

\* The command of a step (the last journal entry after it).
Cmd == log'[Len(log')]
RetiredIsFinal == [][s.st = "RETIRED" => s'.st = "RETIRED" /\ s'.holder = s.holder]_vars
InvalidatedIsFinal == [][s.st = "INVALIDATED" => s'.st = "INVALIDATED"]_vars
\* The holder changes only by the registry's answer to the pending transfer request.
HolderOnlyByConfirmedTransfer == [][s'.holder # s.holder => s.pend.kind # NONE /\ s.pend.kind = "TRANSFER" /\ s'.holder = s.pend.to]_vars
\* Version 5: an approval applies only to the record as it was proposed.
ApprovalOnUnchangedRecord == [][Cmd.kind = "APPROVE" => s.proposal.fresh]_vars
\* A stale epoch is rejected: a reverification decision applies only at the epoch it was prepared at.
ResumeOnCurrentEpoch == [][Cmd.kind = "DECIDE_RESUME" => s.review = "FRESH"]_vars
\* An unknown is not a failure: a record is disputed only by a person, an evidence correction, a registry answer
\* that does not apply, or a difference a statement showed; never by an entry a statement did not cover.
UnknownIsNotFailure == [][(s'.st = "DISPUTED" /\ s.st # "DISPUTED")
                          => Cmd.kind \in {"DISPUTE", "AMEND_EVIDENCE", "DELIVER"} \/ (Cmd.kind = "RECONCILE" /\ Observed(s, Cmd) = "DIFF")]_vars
\* A partial or stale statement clears nothing.
IncompleteClearsNothing == [][Cmd.kind = "RECONCILE" /\ Cmd.q # "FULL" => (s.finding => s'.finding) /\ (s'.reconciled => s.reconciled)]_vars

\* A stated limit, not a property of the design: the market cannot see an outside change of the registry entry until
\* a statement shows it, so units may trade while the registry differs (check limit-outside-change, expected VIOLATED).
RegistryAgreesWhileTradable == s.asset = "LISTABLE" => ~s.reg.diff

\* Witnesses, checked one at a time and expected VIOLATED: each shows that a state the properties speak about is
\* reached, so that a PASS is not the result of an unreachable case.
WitnessNoRetirement == s.st # "RETIRED"
WitnessNoInvalidation == s.st # "INVALIDATED"
WitnessNoBuyerUnits == \A t \in Tenants \ {Registrant} : s.units[t] = 0
WitnessNoListingAfterTransfer == ~(s.st = "LISTED" /\ s.holder # Registrant)
WitnessNoTradingAfterDecision == ~(s.decided # {} /\ s.asset = "LISTABLE")
WitnessNoStaleReview == s.review # "STALE"
WitnessNoKnownDifference == ~s.known
WitnessNoRefusedAnswer == ~(s.ev.kind # NONE /\ s.finding /\ s.st = "DISPUTED")
=============================================================================
