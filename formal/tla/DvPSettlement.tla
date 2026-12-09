---------------------------- MODULE DvPSettlement ----------------------------
(***************************************************************************)
(* Research model of the Phase IV delivery-versus-payment (DvP) settlement *)
(* of NaFT Market, for the methods that cross a system boundary (B escrow, *)
(* C external registry, D local chain). Method A (internal atomic) settles *)
(* inside one transaction and is not modelled.                             *)
(*                                                                         *)
(* A seller proposes (units reserved), the buyer accepts (funds reserved,  *)
(* conditions verified), an operator executes (both legs move to the       *)
(* settlement's in-flight account and one instruction is created). A relay *)
(* hands the instruction to the provider, which may include, finalise,     *)
(* reorganise, reject or later reverse the transfer, and sends notices     *)
(* that the network may delay, repeat, reorder or lose. Reconciliation     *)
(* compares the provider's statement with the books; two officers decide   *)
(* what reconciliation cannot.                                             *)
(*                                                                         *)
(* Mapping to the implementation (packages/market-core/settlement-service, *)
(* packages/settlement-engine/{dvp,reconciliation}.mjs, adapters/          *)
(* settlement-providers/relay.mjs):                                        *)
(*   st        settlement.status; REVIEW = RECONCILIATION_REQUIRED; NONE = *)
(*             not proposed yet                                            *)
(*   halted    market halt; fresh = the verification context recorded at  *)
(*             preparation still matches (DVP_CONTEXT_STALE otherwise)     *)
(*   resF/resU DVP-RESERVED:<id>; flF/flU DVP-PENDING or DVP-ESCROW:<id>;  *)
(*             bAvail/sAvail the parties' AVAILABLE accounts; sGot/bGot    *)
(*             what the seller and buyer received by settlement            *)
(*   nIns      instructions created (EXECUTE_DVP_SETTLEMENT)               *)
(*   nPost     SETTLEMENT entries of the payment leg                       *)
(*   corrected settlement.corrections not empty (two-person reversal)      *)
(*   wire/ext  instruction relayed and not yet received / the provider's   *)
(*             transfer (mock provider status)                             *)
(*   stray     a second external transfer for the same settlement          *)
(*   odd       a statement item that claims the settlement on a layer its  *)
(*             method does not use (UNKNOWN_EXTERNAL_TX, UNEXPECTED_LAYER) *)
(*   net/seen  notices sent / notice sequence numbers the market recorded  *)
(*   lastSeq, incl, conflict  instruction.last_sequence, .included,        *)
(*             .conflict                                                   *)
(*   xs        reconciliation exceptions, one per finding id               *)
(*                                                                         *)
(* Each market action is one MarketService.execute command (atomic).      *)
(* Abstractions: one buyer and one seller; fixed amount and quantity; no   *)
(* fees; no amount or quantity mismatch; explicit finality (DEPTH finality *)
(* reaching depth is FINALIZED here); time is abstract, so a deadline or a *)
(* confirmation timeout can pass at any step; a reconciliation run is one  *)
(* step per settlement. Finding ids stand for the code's content hashes:   *)
(* the same finding always has the same id and a changed detail a new one.*)
(*                                                                         *)
(* The correct model describes execution version 4 (reconciliation rule   *)
(* set 2). Version 3 behaviour is kept for replay; four mutants stand for  *)
(* it: RECON_IGNORES_SECOND_TRANSFER, SKIP_CORRECTED_SETTLEMENTS,         *)
(* RERAISE_DECIDED and ACK_WITHOUT_RECHECK. The last three were found     *)
(* while writing this model, not by TLC.                                   *)
(*                                                                         *)
(* Officers follow a procedure that the code cannot enforce: an outcome    *)
(* that changes the books needs evidence of the external state (Evidence). *)
(* The HUMAN_WITHOUT_EVIDENCE mutant shows what depends on it.             *)
(*                                                                         *)
(* The model is finite: results hold for the constants of each checked    *)
(* configuration only, and are not a proof about the code.                 *)
(*                                                                         *)
(* Faults: environment faults that may happen (STRAY second transfer, ODD  *)
(* statement item, CONFLICT notice id reused with other content, LIE       *)
(* provider sends a false REJECTED after inclusion or finality).           *)
(* Bugs: mutation names used to show that a property can fail. The        *)
(* correct model uses Bugs = {}.                                           *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, Sequences, TLC

CONSTANTS Dvps, MaxSeq, Amt, Qty, InitFunds, InitUnits, Faults, Bugs

ASSUME /\ MaxSeq \in Nat /\ Amt \in Nat \ {0} /\ Qty \in Nat \ {0}
       /\ InitFunds \in Nat /\ InitUnits \in Nat
       /\ Faults \subseteq {"STRAY", "ODD", "CONFLICT", "LIE"}

Bug(b) == b \in Bugs
Fault(f) == f \in Faults

Pre == {"PENDING", "RESERVED", "PREPARED"}
Flight == {"EXECUTING", "CONFIRMING", "REVIEW"}
Terminal == {"SETTLED", "FAILED", "EXPIRED", "CANCELLED"}
Status == {"NONE"} \cup Pre \cup Flight \cup Terminal
Moving == {"EXECUTING", "CONFIRMING"}        \* requireReconciliation moves these to REVIEW
ExtStates == {"NONE", "SUBMITTED", "INCLUDED", "FINAL", "REJECTED", "REVERTED"}
ExtDone == {"FINAL", "REJECTED", "REVERTED"}
Kinds == {"ACCEPTED", "INCLUDED", "FINALIZED", "REORGED_OUT", "REJECTED", "REVERTED_FINAL", "TIMEOUT", "UNKNOWN"}
Notices == [d : Dvps, k : Kinds, s : 1..MaxSeq]
Outcomes == {"CONFIRM_SETTLED", "CONFIRM_FAILED", "REVERSE_SETTLEMENT", "ACKNOWLEDGE"}

\* Finding ids. A notice that escalates opens an exception of its own (N1, N2, ...). In the code the
\* id of an UNCONFIRMED_SETTLEMENT finding also depends on the statement statuses, so a changed
\* statement opens a new exception; the model uses one id per kind, which gives fewer exceptions
\* than the code (conservative for ReviewHasException and FlightEnds).
\* A DOUBLE_POSTING finding for more than one transfer lists the items with their statuses, so its id
\* changes with them, as in the code: a later change (a reversal, say) is reported again.
NoticeFinding(s) == "N" \o ToString(s)
StmtStatus(e) == CASE e = "NONE" -> "ABSENT"
                   [] e \in {"SUBMITTED", "INCLUDED"} -> "PENDING"
                   [] e = "FINAL" -> "FINAL"
                   [] OTHER -> "REVERTED"
DoubleFinding(e, s) == "DOUBLE:" \o StmtStatus(e) \o "+" \o s
DoubleFindings == {DoubleFinding(e, s) : e \in ExtStates, s \in {"PENDING", "FINAL"}}
Findings ==
  {"TIMEOUT", "CONFLICT", "DOUBLE_FINAL", "SETTLED_BUT_REVERTED", "SETTLED_UNCONFIRMED", "FAILED_BUT_FINAL",
   "UNCONFIRMED", "ODD", "EARLY"} \cup {NoticeFinding(s) : s \in 1..MaxSeq} \cup DoubleFindings

\* An exception: OPEN, PROPOSED (with the proposed outcome), or RESOLVED (and whether the approver
\* was the proposer). Officers are interchangeable, so the model records only whether approver and
\* proposer were the same person; the code refuses that with SECOND_PERSON_REQUIRED.
XNone == [s |-> "NONE", o |-> "-", self |-> FALSE]
XOpen == [XNone EXCEPT !.s = "OPEN"]
Live(x) == x.s \in {"OPEN", "PROPOSED"}

RECURSIVE SumOver(_, _)
SumOver(f, D) == IF D = {} THEN 0 ELSE LET d == CHOOSE x \in D : TRUE IN f[d] + SumOver(f, D \ {d})
Total(f) == SumOver(f, Dvps)

VARIABLES
  st, nIns, nPost, corrected,                  \* settlement records
  halted, fresh,                               \* execution conditions
  bAvail, sAvail, resF, resU, flF, flU, sGot, bGot,   \* internal ledger
  wire, ext, stray, odd, pseq, net, everFinal, \* outside the market
  seen, lastSeq, incl, conflict,               \* what the market recorded about notices
  xs                                           \* reconciliation exceptions

statusVars == <<st, nIns, nPost, corrected>>
condVars == <<halted, fresh>>
ledgerVars == <<bAvail, sAvail, resF, resU, flF, flU, sGot, bGot>>
outVars == <<wire, ext, stray, odd, pseq, net, everFinal>>
noticeVars == <<seen, lastSeq, incl, conflict>>
vars == <<statusVars, condVars, ledgerVars, outVars, noticeVars, xs>>

Init ==
  /\ st = [d \in Dvps |-> "NONE"] /\ nIns = [d \in Dvps |-> 0] /\ nPost = [d \in Dvps |-> 0]
  /\ corrected = [d \in Dvps |-> FALSE]
  /\ halted = FALSE /\ fresh = [d \in Dvps |-> FALSE]
  /\ bAvail = InitFunds /\ sAvail = InitUnits /\ sGot = 0 /\ bGot = 0
  /\ resF = [d \in Dvps |-> 0] /\ resU = [d \in Dvps |-> 0] /\ flF = [d \in Dvps |-> 0] /\ flU = [d \in Dvps |-> 0]
  /\ wire = [d \in Dvps |-> FALSE] /\ ext = [d \in Dvps |-> "NONE"] /\ stray = [d \in Dvps |-> "NONE"]
  /\ odd = [d \in Dvps |-> FALSE] /\ pseq = [d \in Dvps |-> 0] /\ net = {} /\ everFinal = [d \in Dvps |-> FALSE]
  /\ seen = [d \in Dvps |-> {}] /\ lastSeq = [d \in Dvps |-> 0] /\ incl = [d \in Dvps |-> FALSE]
  /\ conflict = [d \in Dvps |-> FALSE]
  /\ xs = [d \in Dvps |-> [f \in Findings |-> XNone]]

-----------------------------------------------------------------------------
(* Shared effects.                                                         *)

\* settleDvp: both legs leave the in-flight account; one SETTLEMENT posting.
Settle(d) ==
  /\ st' = [st EXCEPT ![d] = "SETTLED"]
  /\ nPost' = [nPost EXCEPT ![d] = @ + 1]
  /\ sGot' = sGot + flF[d] /\ bGot' = bGot + flU[d]
  /\ flF' = [flF EXCEPT ![d] = 0] /\ flU' = [flU EXCEPT ![d] = 0]
  /\ UNCHANGED <<nIns, corrected, bAvail, sAvail, resF, resU>>

\* releaseDvp: whatever the settlement still holds goes back to its owner.
Release(d, to) ==
  LET keepUnits == Bug("SKIP_UNITS_RELEASE") /\ to = "FAILED" IN
  /\ st' = [st EXCEPT ![d] = to]
  /\ bAvail' = bAvail + resF[d] + flF[d]
  /\ sAvail' = sAvail + resU[d] + (IF keepUnits THEN 0 ELSE flU[d])
  /\ resF' = [resF EXCEPT ![d] = 0] /\ resU' = [resU EXCEPT ![d] = 0] /\ flF' = [flF EXCEPT ![d] = 0]
  /\ flU' = [flU EXCEPT ![d] = IF keepUnits THEN @ ELSE 0]
  /\ UNCHANGED <<nIns, nPost, corrected, sGot, bGot>>

\* REVERSE_SETTLEMENT: new reversal and return entries; the record stays SETTLED.
Reverse(d) ==
  /\ corrected' = [corrected EXCEPT ![d] = TRUE]
  /\ sGot' = sGot - Amt /\ bAvail' = bAvail + Amt /\ bGot' = bGot - Qty /\ sAvail' = sAvail + Qty
  /\ UNCHANGED <<st, nIns, nPost, resF, resU, flF, flU>>

SetStatus(d, to) == /\ st' = [st EXCEPT ![d] = to] /\ UNCHANGED <<nIns, nPost, corrected, ledgerVars>>
NoBooks == UNCHANGED <<statusVars, ledgerVars>>

\* openDvpException: one exception per finding id; an existing one is returned as it is.
Open(d, F) == xs' = [xs EXCEPT ![d] = [f \in Findings |-> IF f \in F /\ xs[d][f].s = "NONE" THEN XOpen ELSE xs[d][f]]]

-----------------------------------------------------------------------------
(* Market commands.                                                        *)

Propose(d) ==
  /\ st[d] = "NONE" /\ ~halted /\ sAvail >= Qty
  /\ st' = [st EXCEPT ![d] = "PENDING"]
  /\ sAvail' = sAvail - Qty /\ resU' = [resU EXCEPT ![d] = Qty]
  /\ UNCHANGED <<nIns, nPost, corrected, bAvail, resF, flF, flU, sGot, bGot, condVars, outVars, noticeVars, xs>>

\* ACCEPT: PENDING -> RESERVED -> PREPARED in one command. A condition outside this model
\* (policy, evidence) can leave it RESERVED with blocked reasons.
Accept(d) ==
  /\ st[d] = "PENDING" /\ ~halted /\ bAvail >= Amt
  /\ \E ok \in BOOLEAN :
       /\ st' = [st EXCEPT ![d] = IF ok THEN "PREPARED" ELSE "RESERVED"]
       /\ fresh' = [fresh EXCEPT ![d] = ok]
  /\ bAvail' = bAvail - Amt /\ resF' = [resF EXCEPT ![d] = Amt]
  /\ UNCHANGED <<nIns, nPost, corrected, halted, sAvail, resU, flF, flU, sGot, bGot, outVars, noticeVars, xs>>

Prepare(d) ==
  /\ st[d] \in {"RESERVED", "PREPARED"} /\ ~halted /\ (st[d] = "RESERVED" \/ ~fresh[d])
  /\ st' = [st EXCEPT ![d] = "PREPARED"] /\ fresh' = [fresh EXCEPT ![d] = TRUE]
  /\ UNCHANGED <<nIns, nPost, corrected, halted, ledgerVars, outVars, noticeVars, xs>>

\* EXECUTE: only from PREPARED without an instruction, on current conditions.
\* The RETRY_FROM_REVIEW mutant re-instructs an unknown outcome on the context recorded before.
Execute(d) ==
  LET retry == Bug("RETRY_FROM_REVIEW") /\ st[d] = "REVIEW" IN
  /\ \/ st[d] = "PREPARED" /\ nIns[d] = 0
     \/ retry
  /\ ~halted \/ Bug("EXECUTE_WHILE_HALTED")
  /\ fresh[d] \/ retry \/ Bug("NO_CONTEXT_FENCE")
  /\ st' = [st EXCEPT ![d] = "EXECUTING"] /\ fresh' = [fresh EXCEPT ![d] = FALSE]
  /\ nIns' = [nIns EXCEPT ![d] = @ + 1]
  /\ flF' = [flF EXCEPT ![d] = @ + resF[d]] /\ flU' = [flU EXCEPT ![d] = @ + resU[d]]
  /\ resF' = [resF EXCEPT ![d] = 0] /\ resU' = [resU EXCEPT ![d] = 0]
  /\ UNCHANGED <<nPost, corrected, bAvail, sAvail, sGot, bGot, halted, outVars, noticeVars, xs>>

Cancel(d) ==
  /\ st[d] \in Pre \/ (Bug("CANCEL_IN_FLIGHT") /\ st[d] \in Moving)
  /\ Release(d, "CANCELLED") /\ fresh' = [fresh EXCEPT ![d] = FALSE]
  /\ UNCHANGED <<halted, outVars, noticeVars, xs>>

Expire(d) ==
  /\ st[d] \in Pre
  /\ Release(d, "EXPIRED") /\ fresh' = [fresh EXCEPT ![d] = FALSE]
  /\ UNCHANGED <<halted, outVars, noticeVars, xs>>

\* sweepDvp: the confirmation deadline passed while executing or confirming.
Timeout(d) ==
  /\ st[d] \in Moving
  /\ IF Bug("FAIL_ON_TIMEOUT") THEN Release(d, "FAILED") /\ UNCHANGED xs
     ELSE /\ SetStatus(d, "REVIEW")
          /\ IF Bug("NO_EXCEPTION_ON_TIMEOUT") THEN UNCHANGED xs ELSE Open(d, {"TIMEOUT"})
  /\ UNCHANGED <<condVars, outVars, noticeVars>>

\* A halt or a change of conditions matters only to settlements not executed yet. A halt during
\* flight does not change a settlement (the code records an alert at finality), so the model
\* halts only while some settlement is still before execution.
BeforeExecution == \E d \in Dvps : st[d] \in {"NONE"} \cup Pre
Halt == /\ BeforeExecution /\ ~halted /\ halted' = TRUE
        /\ UNCHANGED <<statusVars, fresh, ledgerVars, outVars, noticeVars, xs>>
Resume == /\ halted /\ halted' = FALSE
          /\ UNCHANGED <<statusVars, fresh, ledgerVars, outVars, noticeVars, xs>>
\* Evidence, policy or a participant changed after preparation: recorded contexts are stale.
\* (fresh is TRUE only for a PREPARED settlement whose recorded context is current.)
ConditionsChange == /\ \E d \in Dvps : fresh[d]
                    /\ fresh' = [d \in Dvps |-> FALSE]
                    /\ UNCHANGED <<statusVars, halted, ledgerVars, outVars, noticeVars, xs>>

-----------------------------------------------------------------------------
(* Notices (INGEST_SETTLEMENT_NOTICE, noticeEffect).                       *)

\* Not yet final, or definitively failed: wait in review (REVIEW_KEPT) or move there with an exception.
Hold(d, f) == IF st[d] = "REVIEW" THEN NoBooks /\ UNCHANGED xs
              ELSE SetStatus(d, "REVIEW") /\ Open(d, {f})

ReceiveAfterEnd(n) ==
  LET d == n.d
      contradicts == \/ st[d] = "SETTLED" /\ n.k \in {"REJECTED", "REVERTED_FINAL", "REORGED_OUT"}
                     \/ st[d] = "FAILED" /\ n.k \in {"FINALIZED", "INCLUDED"}
                     \/ st[d] \in {"CANCELLED", "EXPIRED"}
  IN
  /\ UNCHANGED <<lastSeq, incl, conflict>>
  /\ IF Bug("ROLLBACK_ON_REVERT") /\ st[d] = "SETTLED" /\ n.k = "REVERTED_FINAL"
     THEN \* the internal ledger rolled back as if the external outcome could be undone
          /\ st' = [st EXCEPT ![d] = "FAILED"]
          /\ sGot' = sGot - Amt /\ bAvail' = bAvail + Amt /\ bGot' = bGot - Qty /\ sAvail' = sAvail + Qty
          /\ UNCHANGED <<nIns, nPost, corrected, resF, resU, flF, flU, xs>>
     ELSE IF Bug("DOUBLE_POST") /\ st[d] = "SETTLED" /\ n.k = "FINALIZED"
     THEN /\ nPost' = [nPost EXCEPT ![d] = @ + 1]
          /\ UNCHANGED <<st, nIns, corrected, ledgerVars, xs>>
     ELSE IF contradicts THEN NoBooks /\ Open(d, {NoticeFinding(n.s)})
     ELSE NoBooks /\ UNCHANGED xs

ReceiveInFlight(n) ==
  LET d == n.d
      k == n.k
      f == NoticeFinding(n.s)
      failNow == Release(d, "FAILED") /\ UNCHANGED xs
  IN
  /\ lastSeq' = [lastSeq EXCEPT ![d] = n.s]
  /\ incl' = [incl EXCEPT ![d] = IF k = "REORGED_OUT" THEN FALSE ELSE IF k \in {"INCLUDED", "FINALIZED"} THEN TRUE ELSE @]
  /\ UNCHANGED conflict
  /\ IF k = "FINALIZED" THEN (IF conflict[d] THEN Hold(d, f) ELSE Settle(d) /\ UNCHANGED xs)
     ELSE IF k \in {"REJECTED", "REVERTED_FINAL"} THEN
          (IF k = "REJECTED" /\ incl[d] /\ ~Bug("REJECT_IGNORES_INCLUSION") THEN Hold(d, f)
           ELSE IF conflict[d] THEN Hold(d, f)
           ELSE failNow)
     ELSE IF k = "TIMEOUT" /\ Bug("FAIL_ON_TIMEOUT") THEN failNow
     ELSE IF k = "UNKNOWN" /\ Bug("FAIL_ON_UNKNOWN") THEN failNow
     ELSE IF k \in {"TIMEOUT", "UNKNOWN"} THEN Hold(d, f)
     ELSE IF st[d] = "REVIEW" THEN NoBooks /\ UNCHANGED xs
     ELSE SetStatus(d, "CONFIRMING") /\ UNCHANGED xs

\* A repeated notice (same id and content) is ignored before anything else, so it is not an action here.
Receive(n) ==
  LET d == n.d IN
  /\ n \in net /\ n.s \notin seen[d]
  /\ seen' = [seen EXCEPT ![d] = @ \cup {n.s}]
  /\ UNCHANGED <<condVars, outVars>>
  /\ IF st[d] \in Terminal THEN ReceiveAfterEnd(n)
     ELSE IF n.s <= lastSeq[d] THEN NoBooks /\ UNCHANGED <<lastSeq, incl, conflict, xs>>   \* STALE_IGNORED
     ELSE ReceiveInFlight(n)

\* The same notice id arrives with different content: the provider contradicts itself.
ConflictNotice(d) ==
  /\ Fault("CONFLICT") /\ seen[d] # {} /\ ~conflict[d]
  /\ conflict' = [conflict EXCEPT ![d] = TRUE]
  /\ IF st[d] \in Moving THEN SetStatus(d, "REVIEW") ELSE NoBooks
  /\ Open(d, {"CONFLICT"})
  /\ UNCHANGED <<condVars, outVars, seen, lastSeq, incl>>

-----------------------------------------------------------------------------
(* Reconciliation (RUN_SETTLEMENT_RECONCILIATION, reconcile rule set 2).   *)

Items(d) == (IF ext[d] # "NONE" THEN 1 ELSE 0) + (IF stray[d] # "NONE" THEN 1 ELSE 0)
Finals(d) == (IF ext[d] = "FINAL" THEN 1 ELSE 0) + (IF stray[d] = "FINAL" THEN 1 ELSE 0)
Reverted(d) == ext[d] \in {"REJECTED", "REVERTED"}
AnyPending(d) == ext[d] \in {"SUBMITTED", "INCLUDED"} \/ stray[d] = "PENDING"
Strict == ~Bug("RECON_IGNORES_SECOND_TRANSFER")       \* rule set 1 lacks the double-transfer rule
Executed(d) == st[d] \in Flight \cup {"SETTLED", "FAILED"}

AutoFinal(d) == st[d] \in Flight /\ Finals(d) = 1 /\ (Strict => Items(d) = 1) /\ ~conflict[d]
AutoFail(d) == /\ st[d] \in Flight /\ Finals(d) = 0 /\ Reverted(d) /\ ~conflict[d]
               /\ IF Strict THEN Items(d) = 1 ELSE ~AnyPending(d)

\* Findings that need two people.
HumanFindings(d) ==
  (IF Fault("ODD") /\ odd[d] THEN {"ODD"} ELSE {})
  \cup (IF ~Executed(d) /\ Items(d) > 0 THEN {"EARLY"} ELSE {})
  \cup (IF ~Executed(d) \/ (corrected[d] /\ Bug("SKIP_CORRECTED_SETTLEMENTS")) THEN {}
        ELSE (IF Finals(d) > 1 THEN {"DOUBLE_FINAL"} ELSE {})
             \cup (IF Strict /\ Items(d) > 1 /\ Finals(d) <= 1 THEN {DoubleFinding(ext[d], stray[d])} ELSE {})
             \* RECON_STATUS_BLIND compares the transfers only, not the settlement's status.
             \cup (IF corrected[d] \/ Bug("RECON_STATUS_BLIND") THEN {}
                   ELSE IF st[d] = "SETTLED" /\ Finals(d) # 1 /\ Reverted(d) THEN {"SETTLED_BUT_REVERTED"}
                   ELSE IF st[d] = "SETTLED" /\ Finals(d) # 1 THEN {"SETTLED_UNCONFIRMED"}
                   ELSE IF st[d] = "FAILED" /\ Finals(d) = 1 THEN {"FAILED_BUT_FINAL"}
                   ELSE IF st[d] = "REVIEW" /\ ~AutoFinal(d) /\ ~AutoFail(d) THEN {"UNCONFIRMED"}
                   ELSE {}))

Reconcile(d) ==
  LET raise == {f \in HumanFindings(d) : xs[d][f].s # "RESOLVED" \/ Bug("RERAISE_DECIDED")}
  IN
  /\ \/ AutoFinal(d) \/ AutoFail(d)
     \/ \E f \in raise : xs[d][f].s = "NONE"
     \/ raise # {} /\ st[d] \in Moving
  /\ Open(d, raise)
  /\ UNCHANGED <<condVars, outVars, noticeVars>>
  /\ IF AutoFinal(d) THEN Settle(d)
     ELSE IF AutoFail(d) THEN Release(d, "FAILED")
     ELSE IF raise # {} /\ st[d] \in Moving THEN SetStatus(d, "REVIEW")
     ELSE NoBooks

-----------------------------------------------------------------------------
(* Two-person resolution (PROPOSE / APPROVE_SETTLEMENT_RESOLUTION).        *)

OtherLive(d, f) == \E g \in Findings \ {f} : Live(xs[d][g])
Applicable(d, f, o) ==
  CASE o \in {"CONFIRM_SETTLED", "CONFIRM_FAILED"} -> st[d] = "REVIEW"
    [] o = "REVERSE_SETTLEMENT" -> st[d] = "SETTLED" /\ ~corrected[d]
    [] o = "ACKNOWLEDGE" -> st[d] # "REVIEW" \/ OtherLive(d, f)
\* The officers' procedure: a decision that changes the books rests on the external state.
Evidence(d, o) ==
  \/ Bug("HUMAN_WITHOUT_EVIDENCE")
  \/ CASE o = "CONFIRM_SETTLED" -> ext[d] = "FINAL"
       [] o \in {"CONFIRM_FAILED", "REVERSE_SETTLEMENT"} -> ext[d] \in {"REJECTED", "REVERTED"}
       [] o = "ACKNOWLEDGE" -> TRUE

\* Abstraction: officers work on one proposal per settlement at a time.
ProposeResolution(d, f, o) ==
  /\ xs[d][f].s = "OPEN" /\ Applicable(d, f, o) /\ Evidence(d, o)
  /\ ~\E g \in Findings : xs[d][g].s = "PROPOSED"
  /\ xs' = [xs EXCEPT ![d][f] = [s |-> "PROPOSED", o |-> o, self |-> FALSE]]
  /\ UNCHANGED <<statusVars, condVars, ledgerVars, outVars, noticeVars>>

\* Version 4 re-checks ACKNOWLEDGE at approval, like the other outcomes.
CanApprove(d, f, self) ==
  LET x == xs[d][f] IN
  /\ x.s = "PROPOSED" /\ (~self \/ Bug("SELF_APPROVAL"))
  /\ IF x.o = "ACKNOWLEDGE" THEN Bug("ACK_WITHOUT_RECHECK") \/ Applicable(d, f, x.o) ELSE Applicable(d, f, x.o)
  /\ Evidence(d, x.o)

Approve(d, f, self) ==
  LET x == xs[d][f] IN
  /\ CanApprove(d, f, self)
  /\ xs' = [xs EXCEPT ![d][f] = [s |-> "RESOLVED", o |-> "-", self |-> self]]
  /\ UNCHANGED <<condVars, outVars, noticeVars>>
  /\ IF x.o = "CONFIRM_SETTLED" THEN Settle(d)
     ELSE IF x.o = "CONFIRM_FAILED" THEN Release(d, "FAILED")
     ELSE IF x.o = "REVERSE_SETTLEMENT" THEN Reverse(d)
     ELSE NoBooks

\* The second officer sends a proposal back.
Reject(d, f) ==
  /\ xs[d][f].s = "PROPOSED"
  /\ xs' = [xs EXCEPT ![d][f] = XOpen]
  /\ UNCHANGED <<statusVars, condVars, ledgerVars, outVars, noticeVars>>
\* A proposal that can no longer be approved (the state moved on) is sent back.
RejectStuck(d, f) == Reject(d, f) /\ ~CanApprove(d, f, FALSE)

-----------------------------------------------------------------------------
(* Outside the market: relay, provider, statements.                        *)

\* The relay hands the instruction over while the settlement is in flight; the provider
\* accepts one instruction per settlement and ignores a repeated one.
Relay(d) == /\ st[d] \in Flight /\ nIns[d] >= 1 /\ ~wire[d] /\ ext[d] = "NONE"
            /\ wire' = [wire EXCEPT ![d] = TRUE]
            /\ UNCHANGED <<statusVars, condVars, ledgerVars, ext, stray, odd, pseq, net, everFinal, noticeVars, xs>>
ProviderReceive(d) == /\ wire[d] /\ ext[d] = "NONE"
                      /\ wire' = [wire EXCEPT ![d] = FALSE] /\ ext' = [ext EXCEPT ![d] = "SUBMITTED"]
                      /\ UNCHANGED <<statusVars, condVars, ledgerVars, stray, odd, pseq, net, everFinal, noticeVars, xs>>

\* A notice with the next sequence number; beyond MaxSeq notices are lost.
Send(d, k) == IF pseq[d] < MaxSeq
              THEN /\ pseq' = [pseq EXCEPT ![d] = @ + 1]
                   /\ net' = net \cup {[d |-> d, k |-> k, s |-> pseq[d] + 1]}
              ELSE UNCHANGED <<pseq, net>>
Frame == UNCHANGED <<statusVars, condVars, ledgerVars, wire, stray, odd, noticeVars, xs>>
Move(d, from, to, k) == /\ ext[d] = from /\ ext' = [ext EXCEPT ![d] = to] /\ Send(d, k)
                        /\ everFinal' = [everFinal EXCEPT ![d] = @ \/ to = "FINAL"] /\ Frame

Provider(d) ==
  \/ Move(d, "SUBMITTED", "INCLUDED", "INCLUDED")
  \/ Move(d, "INCLUDED", "FINAL", "FINALIZED")
  \/ Move(d, "INCLUDED", "SUBMITTED", "REORGED_OUT")
  \/ Move(d, "SUBMITTED", "REJECTED", "REJECTED")
  \/ Move(d, "FINAL", "REVERTED", "REVERTED_FINAL")
  \/ \E k \in {"ACCEPTED", "TIMEOUT", "UNKNOWN"} :     \* information only; the transfer does not change
       /\ ext[d] \in {"SUBMITTED", "INCLUDED"} /\ pseq[d] < MaxSeq /\ Send(d, k)
       /\ UNCHANGED <<ext, everFinal>> /\ Frame
  \/ /\ Fault("LIE") /\ ext[d] \in {"INCLUDED", "FINAL"} /\ pseq[d] < MaxSeq   \* a false definitive failure
     /\ Send(d, "REJECTED") /\ UNCHANGED <<ext, everFinal>> /\ Frame

\* A second transfer for the same settlement (double payment), and its finality.
StrayTransfer(d) ==
  /\ Fault("STRAY") /\ ext[d] # "NONE" /\ stray[d] # "FINAL"
  /\ stray' = [stray EXCEPT ![d] = IF @ = "NONE" THEN "PENDING" ELSE "FINAL"]
  /\ UNCHANGED <<statusVars, condVars, ledgerVars, wire, ext, odd, pseq, net, everFinal, noticeVars, xs>>
OddItem(d) ==
  /\ Fault("ODD") /\ ~odd[d] /\ odd' = [odd EXCEPT ![d] = TRUE]
  /\ UNCHANGED <<statusVars, condVars, ledgerVars, wire, ext, stray, pseq, net, everFinal, noticeVars, xs>>

-----------------------------------------------------------------------------
Next ==
  \/ Halt \/ Resume \/ ConditionsChange
  \/ \E n \in net : Receive(n)
  \/ \E d \in Dvps :
       \/ Propose(d) \/ Accept(d) \/ Prepare(d) \/ Execute(d) \/ Cancel(d) \/ Expire(d) \/ Timeout(d)
       \/ ConflictNotice(d) \/ Reconcile(d)
       \/ Relay(d) \/ ProviderReceive(d) \/ Provider(d) \/ StrayTransfer(d) \/ OddItem(d)
       \/ \E f \in Findings :
            \/ \E o \in Outcomes : ProposeResolution(d, f, o)
            \/ \E self \in BOOLEAN : Approve(d, f, self)
            \/ Reject(d, f)

Spec == Init /\ [][Next]_vars

Fairness ==
  /\ \A d \in Dvps :
       /\ WF_vars(Relay(d)) /\ WF_vars(ProviderReceive(d)) /\ WF_vars(Reconcile(d))
       /\ WF_vars(\E f \in Findings, o \in Outcomes : ProposeResolution(d, f, o))
       /\ SF_vars(\E f \in Findings : Approve(d, f, FALSE))
       /\ WF_vars(\E f \in Findings : RejectStuck(d, f))
  /\ WF_vars(Resume)
LiveSpec == Spec /\ Fairness

-----------------------------------------------------------------------------
(* Invariants.                                                             *)
TypeOK ==
  /\ st \in [Dvps -> Status] /\ halted \in BOOLEAN /\ fresh \in [Dvps -> BOOLEAN]
  /\ ext \in [Dvps -> ExtStates] /\ stray \in [Dvps -> {"NONE", "PENDING", "FINAL"}]
  /\ net \subseteq Notices /\ \A d \in Dvps : seen[d] \subseteq 1..MaxSeq /\ lastSeq[d] \in 0..MaxSeq
  /\ \A d \in Dvps : \A f \in Findings : xs[d][f].s \in {"NONE", "OPEN", "PROPOSED", "RESOLVED"}

\* Funds and units are conserved and no balance is negative.
FundsConserved ==
  /\ bAvail + Total(resF) + Total(flF) + sGot = InitFunds
  /\ bAvail >= 0 /\ sGot >= 0 /\ \A d \in Dvps : resF[d] >= 0 /\ flF[d] >= 0
UnitsConserved ==
  /\ sAvail + Total(resU) + Total(flU) + bGot = InitUnits
  /\ sAvail >= 0 /\ bGot >= 0 /\ \A d \in Dvps : resU[d] >= 0 /\ flU[d] >= 0

\* Each ledger layer holds exactly what the settlement's state says (dvpInvariants).
LayersMatchState ==
  \A d \in Dvps :
    /\ resU[d] = (IF st[d] \in Pre THEN Qty ELSE 0)
    /\ resF[d] = (IF st[d] \in {"RESERVED", "PREPARED"} THEN Amt ELSE 0)
    /\ flU[d] = (IF st[d] \in Flight THEN Qty ELSE 0)
    /\ flF[d] = (IF st[d] \in Flight THEN Amt ELSE 0)

\* An instruction is created at most once; a settlement is posted at most once.
OneInstruction == \A d \in Dvps : nIns[d] <= 1
OnePosting == \A d \in Dvps : nPost[d] <= 1
SettledIffPosted == \A d \in Dvps : (st[d] = "SETTLED") <=> (nPost[d] = 1)

\* A settlement under review always has an exception two people can resolve.
ReviewHasException == \A d \in Dvps : st[d] = "REVIEW" => \E f \in Findings : Live(xs[d][f])

\* Every resolution was approved by a second person.
TwoPerson == \A d \in Dvps : \A f \in Findings : xs[d][f].s = "RESOLVED" => ~xs[d][f].self

\* A transfer that is final outside the market is never released inside it as failed,
\* cancelled or expired (holds when the provider does not lie; see the LIE configuration).
ExternalFinalNeverReleased == \A d \in Dvps : ext[d] = "FINAL" => st[d] \notin {"FAILED", "EXPIRED", "CANCELLED"}

\* A notice exists only for an instruction; a recorded conflict keeps the settlement out of plain flight.
NoticesFollowInstructions == /\ \A n \in net : nIns[n.d] >= 1
                             /\ \A d \in Dvps : conflict[d] => st[d] \notin Moving

-----------------------------------------------------------------------------
(* Action properties.                                                      *)
Becomes(d, s) == st[d] # s /\ st'[d] = s

\* Terminal records never change (a correction is a new record, not a new status).
TerminalImmutable == [][\A d \in Dvps : st[d] \in Terminal => st'[d] = st[d]]_vars

\* An in-flight settlement fails only on a definitive failure the provider reported or shows.
FailOnlyOnEvidence ==
  [][\A d \in Dvps : (st[d] \in Flight /\ st'[d] = "FAILED") =>
       \/ ext[d] \in {"REJECTED", "REVERTED"}
       \/ \E n \in net : n.d = d /\ n.k \in {"REJECTED", "REVERTED_FINAL"}]_vars

\* After the market saw the transfer included, only a real definitive failure releases it.
FailedAfterInclusionOnlyOnEvidence ==
  [][\A d \in Dvps : (st[d] \in Flight /\ incl[d] /\ st'[d] = "FAILED") => ext[d] \in {"REJECTED", "REVERTED"}]_vars

\* A settlement is posted only after its own transfer was final at the provider.
SettleOnFinalEvidence == [][\A d \in Dvps : Becomes(d, "SETTLED") => everFinal[d]]_vars

\* Review is left only for a terminal outcome; nothing is executed again.
LeaveReviewOnlyToEnd == [][\A d \in Dvps : (st[d] = "REVIEW" /\ st'[d] # "REVIEW") => st'[d] \in {"SETTLED", "FAILED"}]_vars

NoExecuteWhileHalted == [][\A d \in Dvps : Becomes(d, "EXECUTING") => ~halted]_vars
ExecuteOnCurrentContext == [][\A d \in Dvps : Becomes(d, "EXECUTING") => fresh[d]]_vars

-----------------------------------------------------------------------------
(* Liveness (checked with LiveSpec).                                       *)

\* Once the provider's transfer has a final outcome, the settlement leaves flight.
FlightEnds == \A d \in Dvps : (st[d] \in Flight /\ ext[d] \in ExtDone) ~> st[d] \in Terminal

Reported(d, F) == \E f \in F : xs[d][f].s # "NONE"

\* A second transfer for an executed settlement is always reported to people.
DoubleTransferFlagged == \A d \in Dvps : (stray[d] # "NONE") ~> Reported(d, DoubleFindings \cup {"DOUBLE_FINAL"})

\* A settled trade whose external leg was reversed is reported (on its own, or as a reversed item
\* of a double transfer), unless it was already corrected.
ReversalReported ==
  \A d \in Dvps : (st[d] = "SETTLED" /\ Reverted(d)) ~>
     (corrected[d] \/ Reported(d, {"SETTLED_BUT_REVERTED"} \cup {DoubleFinding(e, s) : e \in {"REJECTED", "REVERTED"}, s \in {"PENDING", "FINAL"}}))

\* A settlement released as failed whose transfer is final (possible only with a lying
\* provider) is reported to people, unless the provider reverses that transfer first: then the
\* two sides agree again and there is nothing left to report. The provider's reversal is not a
\* fair action, so a transfer that stays final must be reported. (A first version required the
\* report in every case; TLC found the behaviour where the transfer is reversed before any
\* reconciliation run.)
FailedButFinalReported == \A d \in Dvps : (st[d] = "FAILED" /\ ext[d] = "FINAL") ~> (xs[d]["FAILED_BUT_FINAL"].s # "NONE" \/ ext[d] # "FINAL")

-----------------------------------------------------------------------------
\* Bounds for mutants whose counters could otherwise grow.
Bounded == \A d \in Dvps : nIns[d] <= 2 /\ nPost[d] <= 2
Symmetry == Permutations(Dvps)
=============================================================================
