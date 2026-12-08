---------------------------- MODULE ContinuumMarket ----------------------------
(***************************************************************************)
(* Research model of the NaFT Market lifecycle under evidence changes      *)
(* (Project CONTINUUM, P84-D).                                             *)
(*                                                                         *)
(* A sell lot goes OPEN -> MATCHED -> SETTLEMENT_PENDING -> SETTLED, can   *)
(* be held (SETTLEMENT_HELD), unwound or cancelled, and a settled lot      *)
(* gives a producer allocation that is ACCRUED, FROZEN, RELEASED (paid)    *)
(* or ADJUSTED. Evidence changes happen at NaFT Core, arrive at the market *)
(* as events that may be delayed, repeated or reordered, suspend the asset *)
(* and bump its eligibility epoch. A risk officer resumes or delists the   *)
(* asset; the decision carries the epoch the officer looked at.            *)
(*                                                                         *)
(* Mapping to the implementation (packages/market-core):                   *)
(*   tr  OPEN / CANCELLED       order.status OPEN|PARTIALLY_FILLED / CANCELLED *)
(*       MATCHED                trade and settlement created, first attempt *)
(*                              not yet made (one transaction in the code;  *)
(*                              split here, so the model allows MORE        *)
(*                              interleavings than the code)                *)
(*       SETTLEMENT_PENDING     settlement PENDING or FAILED_RETRYABLE      *)
(*       SETTLEMENT_HELD        settlement ON_HOLD                          *)
(*       SETTLED / UNWOUND      settlement SETTLED / UNWOUND                *)
(*   al  ACCRUED                allocation ACCRUED or RELEASABLE            *)
(*       FROZEN/RELEASED/ADJUSTED  allocation FROZEN / RELEASED / ADJUSTED  *)
(*   pay SCHEDULED/HELD/SENT/PAID  payout SCHEDULED|FAILED_RETRYABLE / HELD *)
(*                              / SENT_AWAITING_ARRIVAL / PAID; immediate   *)
(*                              rails go through SENT here                  *)
(*   epoch                      evidence-control epoch (epochOf)            *)
(*   linked / applied           version of the asset's linked evidence /    *)
(*                              latest version the market has applied       *)
(*                                                                         *)
(* Abstractions: one buyer, one seller (the cooperative), one producer      *)
(* allocation per settled lot, fixed price and share, no fees, no FX, no    *)
(* partial fills, no global halt (except as the GLOBAL_HALT mutant), no     *)
(* event-sequence gaps, no payout return (組戻し). Versions stand for every *)
(* change of the asset's eligibility basis. The model is finite: results    *)
(* hold for the constants of each configuration only, and are not a proof  *)
(* about the whole system or the code.                                     *)
(*                                                                         *)
(* Bugs: a set of mutation names used to show that a property can fail.   *)
(* The correct model uses Bugs = {}.                                       *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, TLC

CONSTANTS Assets, LotsPerAsset, MaxVer, Price, Share, Bugs

ASSUME /\ LotsPerAsset \in Nat \ {0}
       /\ MaxVer \in Nat
       /\ Price \in Nat /\ Share \in Nat /\ Share <= Price

Lots == Assets \X (1..LotsPerAsset)
AssetOf(l) == l[1]
LotsOf(a) == {l \in Lots : l[1] = a}
Bug(b) == b \in Bugs
Cnt(S) == Cardinality(S)

NoView == [ep |-> -1, ver |-> -1, elig |-> FALSE]
InClearing == {"MATCHED", "SETTLEMENT_PENDING", "SETTLEMENT_HELD"}
TradeStates == {"OPEN", "CANCELLED", "SETTLED", "UNWOUND"} \cup InClearing
AllocStates == {"NONE", "ACCRUED", "FROZEN", "RELEASED", "ADJUSTED"}
PayStates == {"NONE", "SCHEDULED", "HELD", "SENT", "PAID", "CANCELLED"}
MarketStates == {"LISTABLE", "SUSPENDED", "DELISTED"}
Events == [a : Assets, v : 1..MaxVer, elig : BOOLEAN]

Roles == {"TRADER", "RISK_OFFICER", "COOP_ADMIN", "INTERNAL_EVENT_SOURCE", "MARKET_ADMIN"}

\* Roles the implementation lets run each step (the roles of PLACE_ORDER,
\* REQUEST_QUOTE, RETRY_SETTLEMENT, INGEST_*_EVENT, DECIDE_REVERIFICATION,
\* RESOLVE_HELD_SETTLEMENT, PREPARE_PAYOUTS, EXECUTE_DUE_PAYOUTS, ...).
Perm(act) ==
  CASE act \in {"Quote", "List", "Match"} -> {"TRADER"}
    [] act = "Attempt" -> {"TRADER", "MARKET_ADMIN"}
    [] act = "Deliver" -> {"INTERNAL_EVENT_SOURCE"}
    [] act = "Observe" -> {"RISK_OFFICER"}
    [] act \in {"Decide", "Resolve"} -> IF Bug("NO_RBAC") THEN Roles ELSE {"RISK_OFFICER"}
    [] act \in {"Schedule", "Execute", "Arrive", "Adjust"} -> {"COOP_ADMIN"}

\* Who may make each kind of change (docs/human-in-the-loop.md). Written apart from Perm.
Allowed(act) ==
  CASE act \in {"Quote", "List", "Match"} -> {"TRADER"}
    [] act = "Attempt" -> {"TRADER", "MARKET_ADMIN"}
    [] act = "Deliver" -> {"INTERNAL_EVENT_SOURCE"}
    [] act \in {"Observe", "Decide", "Resolve"} -> {"RISK_OFFICER"}
    [] act \in {"Schedule", "Execute", "Arrive", "Adjust"} -> {"COOP_ADMIN"}
    [] act = "CoreChange" -> {"NAFT_CORE"}
    [] act = "Init" -> {"NONE"}

VARIABLES
  core, coreElig, inbox,                       \* NaFT Core side and events in transit
  applied, appliedElig, linked, mkt, epoch,    \* what the market knows and decides on
  view, quote,                                 \* risk officer's view; buyer's quote
  tr, ordEp, ordVer, stlEp, stlVer,            \* lots: order and settlement stamps
  al, pay, payEp, payVer, inFlightAtFreeze,    \* producer allocation and payout
  cash, units,                                 \* ledger balances
  nMatch, nSettle, nSend,                      \* history counters (checked only)
  last                                         \* last step and its role (checked only)

coreVars == <<core, coreElig>>
knowVars == <<applied, appliedElig, linked, mkt, epoch>>
humanVars == <<view, quote>>
lotVars == <<tr, ordEp, ordVer, stlEp, stlVer>>
distVars == <<al, pay, payEp, payVer, inFlightAtFreeze>>
bookVars == <<cash, units>>
histVars == <<nMatch, nSettle, nSend>>
vars == <<coreVars, inbox, knowVars, humanVars, lotVars, distVars, bookVars, histVars, last>>

TotalCash == Price * Cnt(Lots)

Init ==
  /\ core = [a \in Assets |-> 0]
  /\ coreElig = [a \in Assets |-> TRUE]
  /\ inbox = {}
  /\ applied = [a \in Assets |-> 0]
  /\ appliedElig = [a \in Assets |-> TRUE]
  /\ linked = [a \in Assets |-> 0]
  /\ mkt = [a \in Assets |-> "LISTABLE"]
  /\ epoch = [a \in Assets |-> 0]
  /\ view = [a \in Assets |-> NoView]
  /\ quote = [a \in Assets |-> NoView]
  /\ tr = [l \in Lots |-> "OPEN"]
  /\ ordEp = [l \in Lots |-> 0]
  /\ ordVer = [l \in Lots |-> 0]
  /\ stlEp = [l \in Lots |-> -1]
  /\ stlVer = [l \in Lots |-> -1]
  /\ al = [l \in Lots |-> "NONE"]
  /\ pay = [l \in Lots |-> "NONE"]
  /\ payEp = [l \in Lots |-> -1]
  /\ payVer = [l \in Lots |-> -1]
  /\ inFlightAtFreeze = [l \in Lots |-> FALSE]
  /\ cash = [buyer |-> TotalCash, clear |-> 0, seller |-> 0, unpaid |-> 0, inflight |-> 0, paid |-> 0]
  /\ units = [a \in Assets |-> [seller |-> 0, book |-> LotsPerAsset, clear |-> 0, buyer |-> 0]]
  /\ nMatch = [l \in Lots |-> 0]
  /\ nSettle = [l \in Lots |-> 0]
  /\ nSend = [l \in Lots |-> 0]
  /\ last = [act |-> "Init", role |-> "NONE"]

Did(act, r) == last' = [act |-> act, role |-> r]

-----------------------------------------------------------------------------
(* NaFT Core: the evidence of an asset changes (revocation, update,        *)
(* methodology change, rights expiry ...). The new version may or may not  *)
(* be eligible. The event is sent to the market and may arrive late, more  *)
(* than once, or after a later event.                                      *)
CoreChange(a) ==
  /\ core[a] < MaxVer
  /\ \E e \in BOOLEAN :
       /\ core' = [core EXCEPT ![a] = @ + 1]
       /\ coreElig' = [coreElig EXCEPT ![a] = e]
       /\ inbox' = inbox \cup {[a |-> a, v |-> core[a] + 1, elig |-> e]}
  /\ last' = [act |-> "CoreChange", role |-> "NAFT_CORE"]
  /\ UNCHANGED <<knowVars, humanVars, lotVars, distVars, bookVars, histVars>>

(* The market applies an event: suspend the asset, bump its epoch, cancel  *)
(* resting orders, hold pending settlements, freeze unpaid allocations and *)
(* hold scheduled payouts. An event not newer than the applied version is  *)
(* a duplicate and changes nothing.                                         *)
Deliver(e) ==
  /\ inbox' \in {inbox, inbox \ {e}}
  /\ Did("Deliver", "INTERNAL_EVENT_SOURCE")
  /\ IF e.v <= applied[e.a]
     THEN UNCHANGED <<coreVars, knowVars, humanVars, lotVars, distVars, bookVars, histVars>>
     ELSE LET S == IF Bug("GLOBAL_HALT") THEN Assets ELSE {e.a}
              Hit(l) == AssetOf(l) \in S
              Cancel(l) == Hit(l) /\ tr[l] = "OPEN" /\ ~Bug("NO_CANCEL_ON_SUSPEND")
              Freeze(l) == Hit(l) /\ al[l] = "ACCRUED"
          IN
          /\ applied' = [applied EXCEPT ![e.a] = e.v]
          /\ appliedElig' = [appliedElig EXCEPT ![e.a] = e.elig]
          /\ mkt' = [b \in Assets |-> IF b \in S /\ mkt[b] # "DELISTED" THEN "SUSPENDED" ELSE mkt[b]]
          /\ epoch' = [b \in Assets |-> IF b \in S THEN epoch[b] + 1 ELSE epoch[b]]
          /\ tr' = [l \in Lots |-> IF Cancel(l) THEN "CANCELLED"
                                   ELSE IF Hit(l) /\ tr[l] = "SETTLEMENT_PENDING" THEN "SETTLEMENT_HELD"
                                   ELSE tr[l]]
          /\ ordEp' = [l \in Lots |-> IF Cancel(l) THEN -1 ELSE ordEp[l]]
          /\ ordVer' = [l \in Lots |-> IF Cancel(l) THEN -1 ELSE ordVer[l]]
          /\ units' = [b \in Assets |-> LET c == Cnt({l \in LotsOf(b) : Cancel(l)})
                                       IN [units[b] EXCEPT !.book = @ - c, !.seller = @ + c]]
          /\ al' = [l \in Lots |-> IF Freeze(l) THEN "FROZEN" ELSE al[l]]
          /\ pay' = [l \in Lots |-> IF Freeze(l) /\ pay[l] = "SCHEDULED" /\ ~Bug("NO_PAYOUT_HOLD")
                                    THEN "HELD" ELSE pay[l]]
          /\ inFlightAtFreeze' = [l \in Lots |-> IF Freeze(l) /\ pay[l] = "SENT" THEN TRUE
                                                 ELSE inFlightAtFreeze[l]]
          /\ UNCHANGED <<coreVars, linked, humanVars, stlEp, stlVer, payEp, payVer, cash, histVars>>

-----------------------------------------------------------------------------
(* Risk officer. Observe is reading the asset page; the decision carries   *)
(* the epoch that was on it (expected_epoch).                               *)
Observe(a) ==
  /\ mkt[a] = "SUSPENDED"
  /\ view[a] = NoView
  /\ view' = [view EXCEPT ![a] = [ep |-> epoch[a], ver |-> applied[a], elig |-> appliedElig[a]]]
  /\ Did("Observe", "RISK_OFFICER")
  /\ UNCHANGED <<coreVars, inbox, knowVars, quote, lotVars, distVars, bookVars, histVars>>

Refuse(a) ==
  /\ view' = [view EXCEPT ![a] = NoView]
  /\ UNCHANGED <<coreVars, inbox, knowVars, quote, lotVars, distVars, bookVars, histVars>>

Resume(a) ==
  LET Hit(l) == AssetOf(l) = a
      Unfreeze(l) == Hit(l) /\ al[l] = "FROZEN" /\ ~Bug("NO_UNFREEZE")
      Restamp(l) == Hit(l) /\ (Unfreeze(l) \/ al[l] # "FROZEN")
                    /\ (pay[l] = "HELD" \/ (Bug("RESCHEDULE_IN_FLIGHT") /\ pay[l] = "SENT"))
  IN
  /\ linked' = [linked EXCEPT ![a] = applied[a]]
  /\ mkt' = [mkt EXCEPT ![a] = "LISTABLE"]
  /\ epoch' = [epoch EXCEPT ![a] = @ + 1]
  /\ view' = [view EXCEPT ![a] = NoView]
  /\ al' = [l \in Lots |-> IF Unfreeze(l) THEN "ACCRUED" ELSE al[l]]
  /\ pay' = [l \in Lots |-> IF Restamp(l) THEN "SCHEDULED" ELSE pay[l]]
  /\ payEp' = [l \in Lots |-> IF Restamp(l) THEN epoch[a] + 1 ELSE payEp[l]]
  /\ payVer' = [l \in Lots |-> IF Restamp(l) THEN applied[a] ELSE payVer[l]]
  /\ inFlightAtFreeze' = [l \in Lots |-> IF Unfreeze(l) THEN FALSE ELSE inFlightAtFreeze[l]]
  /\ UNCHANGED <<coreVars, inbox, applied, appliedElig, quote, lotVars, bookVars, histVars>>

Delist(a) ==
  /\ mkt' = [mkt EXCEPT ![a] = "DELISTED"]
  /\ view' = [view EXCEPT ![a] = NoView]
  /\ UNCHANGED <<coreVars, inbox, applied, appliedElig, linked, epoch, quote, lotVars, distVars, bookVars, histVars>>

Decide(a, r) ==
  /\ r \in Perm("Decide")
  /\ mkt[a] = "SUSPENDED"
  /\ view[a] # NoView
  /\ Did("Decide", r)
  /\ IF view[a].ep # epoch[a] /\ ~Bug("NO_DECISION_FENCE")
     THEN Refuse(a)                                       \* STALE_EVIDENCE_EPOCH
     ELSE IF view[a].elig
          THEN IF appliedElig[a] THEN Resume(a)
               ELSE Refuse(a)                             \* REVERIFICATION_PRECONDITIONS_UNMET
          ELSE Delist(a)

-----------------------------------------------------------------------------
(* Trading.                                                                *)
Quote(a) ==
  LET q == [ep |-> epoch[a], ver |-> linked[a], elig |-> TRUE] IN
  /\ mkt[a] = "LISTABLE"
  /\ quote[a] # q
  /\ quote' = [quote EXCEPT ![a] = q]
  /\ Did("Quote", "TRADER")
  /\ UNCHANGED <<coreVars, inbox, knowVars, view, lotVars, distVars, bookVars, histVars>>

List(l) ==
  LET a == AssetOf(l) IN
  /\ tr[l] \in {"CANCELLED", "UNWOUND"}
  /\ mkt[a] = "LISTABLE"
  /\ tr' = [tr EXCEPT ![l] = "OPEN"]
  /\ ordEp' = [ordEp EXCEPT ![l] = epoch[a]]
  /\ ordVer' = [ordVer EXCEPT ![l] = linked[a]]
  /\ units' = [units EXCEPT ![a].seller = @ - (IF Bug("RELIST_WITHOUT_RESERVE") THEN 0 ELSE 1), ![a].book = @ + 1]
  /\ nMatch' = [nMatch EXCEPT ![l] = 0]
  /\ Did("List", "TRADER")
  /\ UNCHANGED <<coreVars, inbox, knowVars, humanVars, stlEp, stlVer, distVars, cash, nSettle, nSend>>

Matchable == IF Bug("NO_MATCH_STATUS_CHECK") THEN {"OPEN", "MATCHED", "SETTLEMENT_PENDING"} ELSE {"OPEN"}

Match(l) ==
  LET a == AssetOf(l) IN
  /\ tr[l] \in Matchable
  /\ mkt[a] = "LISTABLE"
  /\ quote[a] # NoView
  /\ quote[a].ep = epoch[a] \/ Bug("NO_QUOTE_FENCE")       \* QUOTE_STALE_EPOCH
  /\ cash.buyer >= Price
  /\ tr' = [tr EXCEPT ![l] = "MATCHED"]
  /\ quote' = [quote EXCEPT ![a] = NoView]
  /\ stlEp' = [stlEp EXCEPT ![l] = epoch[a]]
  /\ stlVer' = [stlVer EXCEPT ![l] = linked[a]]
  /\ ordEp' = [ordEp EXCEPT ![l] = -1]
  /\ ordVer' = [ordVer EXCEPT ![l] = -1]
  /\ cash' = [cash EXCEPT !.buyer = @ - Price, !.clear = @ + Price]
  /\ units' = [units EXCEPT ![a].book = @ - 1, ![a].clear = @ + 1]
  /\ nMatch' = [nMatch EXCEPT ![l] = @ + 1]
  /\ Did("Match", "TRADER")
  /\ UNCHANGED <<coreVars, inbox, knowVars, view, distVars, nSettle, nSend>>

Attemptable == IF Bug("RETRY_SETTLED") THEN {"MATCHED", "SETTLEMENT_PENDING", "SETTLED"}
               ELSE {"MATCHED", "SETTLEMENT_PENDING"}

Attempt(l, r) ==
  LET a == AssetOf(l) IN
  /\ r \in Perm("Attempt")
  /\ tr[l] \in Attemptable
  /\ Did("Attempt", r)
  /\ IF mkt[a] # "LISTABLE" \/ (stlEp[l] # epoch[a] /\ ~Bug("NO_SETTLE_FENCE"))
     THEN /\ tr' = [tr EXCEPT ![l] = "SETTLEMENT_HELD"]   \* ASSET_SUSPENDED / EVIDENCE_EPOCH_CHANGED
          /\ UNCHANGED <<coreVars, inbox, knowVars, humanVars, ordEp, ordVer, stlEp, stlVer, distVars, bookVars, histVars>>
     ELSE \/ /\ tr[l] = "MATCHED"                         \* simulated retryable failure
             /\ tr' = [tr EXCEPT ![l] = "SETTLEMENT_PENDING"]
             /\ UNCHANGED <<coreVars, inbox, knowVars, humanVars, ordEp, ordVer, stlEp, stlVer, distVars, bookVars, histVars>>
          \/ /\ tr' = [tr EXCEPT ![l] = "SETTLED"]        \* both legs final; allocation accrues
             /\ cash' = [cash EXCEPT !.clear = @ - Price, !.unpaid = @ + Share,
                                     !.seller = @ + (IF Bug("SHARE_NOT_DEDUCTED") THEN Price ELSE Price - Share)]
             /\ units' = [units EXCEPT ![a].clear = @ - 1, ![a].buyer = @ + 1]
             /\ al' = [al EXCEPT ![l] = "ACCRUED"]
             /\ nSettle' = [nSettle EXCEPT ![l] = @ + 1]
             /\ UNCHANGED <<coreVars, inbox, knowVars, humanVars, ordEp, ordVer, stlEp, stlVer, pay, payEp, payVer, inFlightAtFreeze, nMatch, nSend>>

Resolvable == IF Bug("UNWIND_SETTLED") THEN {"SETTLEMENT_HELD", "SETTLED"} ELSE {"SETTLEMENT_HELD"}

(* RESOLVE_HELD_SETTLEMENT: release (re-stamps the basis with the current  *)
(* epoch and version) or unwind (both legs return).                        *)
Resolve(l, r) ==
  LET a == AssetOf(l) IN
  /\ r \in Perm("Resolve")
  /\ tr[l] \in Resolvable
  /\ Did("Resolve", r)
  /\ \/ /\ tr[l] = "SETTLEMENT_HELD"
        /\ mkt[a] = "LISTABLE"
        /\ tr' = [tr EXCEPT ![l] = "SETTLEMENT_PENDING"]
        /\ stlEp' = [stlEp EXCEPT ![l] = epoch[a]]
        /\ stlVer' = [stlVer EXCEPT ![l] = linked[a]]
        /\ UNCHANGED <<coreVars, inbox, knowVars, humanVars, ordEp, ordVer, distVars, bookVars, histVars>>
     \/ /\ tr' = [tr EXCEPT ![l] = "UNWOUND"]
        /\ cash' = [cash EXCEPT !.clear = @ - Price, !.buyer = @ + Price]
        /\ units' = [units EXCEPT ![a].clear = @ - 1, ![a].seller = @ + 1]
        /\ UNCHANGED <<coreVars, inbox, knowVars, humanVars, ordEp, ordVer, stlEp, stlVer, distVars, histVars>>

-----------------------------------------------------------------------------
(* Producer distribution.                                                  *)
Schedule(l) ==
  LET a == AssetOf(l) IN
  /\ al[l] = "ACCRUED"
  /\ pay[l] = "NONE"
  /\ pay' = [pay EXCEPT ![l] = "SCHEDULED"]
  /\ payEp' = [payEp EXCEPT ![l] = epoch[a]]
  /\ payVer' = [payVer EXCEPT ![l] = linked[a]]
  /\ Did("Schedule", "COOP_ADMIN")
  /\ UNCHANGED <<coreVars, inbox, knowVars, humanVars, lotVars, al, inFlightAtFreeze, bookVars, histVars>>

Execute(l) ==
  LET a == AssetOf(l) IN
  /\ pay[l] = "SCHEDULED"
  /\ Did("Execute", "COOP_ADMIN")
  /\ IF \/ ((al[l] = "FROZEN" \/ mkt[a] # "LISTABLE") /\ ~Bug("NO_EXEC_CHECK"))
        \/ (payEp[l] # epoch[a] /\ ~Bug("NO_PAYOUT_FENCE"))
     THEN /\ pay' = [pay EXCEPT ![l] = "HELD"]
          /\ UNCHANGED <<coreVars, inbox, knowVars, humanVars, lotVars, al, payEp, payVer, inFlightAtFreeze, bookVars, histVars>>
     ELSE /\ pay' = [pay EXCEPT ![l] = "SENT"]
          /\ cash' = [cash EXCEPT !.unpaid = @ - Share, !.inflight = @ + Share]
          /\ nSend' = [nSend EXCEPT ![l] = @ + 1]
          /\ UNCHANGED <<coreVars, inbox, knowVars, humanVars, lotVars, al, payEp, payVer, inFlightAtFreeze, units, nMatch, nSettle>>

(* The external transfer arrives. A transfer sent before a freeze cannot   *)
(* be stopped by the market; its arrival is recorded, not prevented.       *)
Arrive(l) ==
  /\ pay[l] = "SENT"
  /\ pay' = [pay EXCEPT ![l] = "PAID"]
  /\ al' = [al EXCEPT ![l] = "RELEASED"]
  /\ inFlightAtFreeze' = [inFlightAtFreeze EXCEPT ![l] = FALSE]
  /\ cash' = [cash EXCEPT !.inflight = @ - Share, !.paid = @ + Share]
  /\ Did("Arrive", "COOP_ADMIN")
  /\ UNCHANGED <<coreVars, inbox, knowVars, humanVars, lotVars, payEp, payVer, units, histVars>>

(* Delisting adjustment: a frozen, unpaid allocation is reversed.          *)
Adjust(l) ==
  LET a == AssetOf(l) IN
  /\ mkt[a] = "DELISTED"
  /\ al[l] = "FROZEN"
  /\ pay[l] \in {"NONE", "HELD"}
  /\ al' = [al EXCEPT ![l] = "ADJUSTED"]
  /\ pay' = [pay EXCEPT ![l] = IF pay[l] = "HELD" THEN "CANCELLED" ELSE "NONE"]
  /\ cash' = [cash EXCEPT !.unpaid = @ - Share, !.seller = @ + Share]
  /\ Did("Adjust", "COOP_ADMIN")
  /\ UNCHANGED <<coreVars, inbox, knowVars, humanVars, lotVars, payEp, payVer, inFlightAtFreeze, units, histVars>>

-----------------------------------------------------------------------------
Next ==
  \/ \E a \in Assets : CoreChange(a) \/ Observe(a) \/ Quote(a) \/ \E r \in Roles : Decide(a, r)
  \/ \E e \in inbox : Deliver(e)
  \/ \E l \in Lots : \/ List(l) \/ Match(l) \/ Schedule(l) \/ Execute(l) \/ Arrive(l) \/ Adjust(l)
                     \/ \E r \in Roles : Attempt(l, r) \/ Resolve(l, r)

Spec == Init /\ [][Next]_vars

(* Liveness assumptions: every new event is eventually delivered; a risk   *)
(* officer eventually looks at a suspended asset and decides; an in-flight *)
(* transfer eventually arrives; the cooperative eventually records a       *)
(* delisting adjustment. Core changes, trading and settlement attempts are *)
(* not assumed to happen.                                                   *)
DeliverNew(a) == \E e \in inbox : e.a = a /\ e.v > applied[a] /\ Deliver(e)
Fairness ==
  /\ \A a \in Assets : WF_vars(DeliverNew(a)) /\ WF_vars(Observe(a)) /\ WF_vars(\E r \in Roles : Decide(a, r))
  /\ \A l \in Lots : WF_vars(Arrive(l)) /\ WF_vars(Adjust(l))
LiveSpec == Spec /\ Fairness

-----------------------------------------------------------------------------
(* Invariants.                                                             *)
TypeOK ==
  /\ core \in [Assets -> 0..MaxVer] /\ coreElig \in [Assets -> BOOLEAN]
  /\ inbox \subseteq Events
  /\ applied \in [Assets -> 0..MaxVer] /\ appliedElig \in [Assets -> BOOLEAN]
  /\ linked \in [Assets -> 0..MaxVer] /\ mkt \in [Assets -> MarketStates] /\ epoch \in [Assets -> Nat]
  /\ tr \in [Lots -> TradeStates] /\ al \in [Lots -> AllocStates] /\ pay \in [Lots -> PayStates]

\* 1. Funds are conserved and no balance is negative.
CashConserved ==
  /\ cash.buyer + cash.clear + cash.seller + cash.unpaid + cash.inflight + cash.paid = TotalCash
  /\ \A k \in DOMAIN cash : cash[k] >= 0

\* 2. Asset quantities are conserved per asset and no position is negative.
UnitsConserved ==
  \A a \in Assets :
    /\ units[a].seller + units[a].book + units[a].clear + units[a].buyer = LotsPerAsset
    /\ \A k \in DOMAIN units[a] : units[a][k] >= 0

\* Balances agree with the lifecycle records (ledger vs. sub-ledgers).
LedgerMatchesRecords ==
  /\ cash.clear = Price * Cnt({l \in Lots : tr[l] \in InClearing})
  /\ cash.unpaid = Share * Cnt({l \in Lots : al[l] \in {"ACCRUED", "FROZEN"} /\ pay[l] \in {"NONE", "SCHEDULED", "HELD"}})
  /\ cash.inflight = Share * Cnt({l \in Lots : pay[l] = "SENT"})
  /\ cash.paid = Share * Cnt({l \in Lots : pay[l] = "PAID"})
  /\ \A a \in Assets :
       /\ units[a].book = Cnt({l \in LotsOf(a) : tr[l] = "OPEN"})
       /\ units[a].clear = Cnt({l \in LotsOf(a) : tr[l] \in InClearing})
       /\ units[a].buyer = Cnt({l \in LotsOf(a) : tr[l] = "SETTLED"})
  /\ \A l \in Lots : (tr[l] = "SETTLED") <=> (al[l] # "NONE")

\* 3. A listed lot is sold at most once.
NoDoubleSale == \A l \in Lots : nMatch[l] <= 1

\* 4. A settlement is finalised at most once.
NoDoubleSettlement == \A l \in Lots : nSettle[l] <= 1

\* 5. An allocation is paid out at most once.
NoDoubleDistribution == \A l \in Lots : nSend[l] <= 1

\* Implementation invariants with the same names as in evidence-control-service.mjs.
LiveOrdersCurrent == \A l \in Lots : tr[l] = "OPEN" => ordEp[l] = epoch[AssetOf(l)]   \* LIVE_ORDER_STALE_EPOCH
ScheduledPayoutsCurrent == \A l \in Lots : pay[l] = "SCHEDULED" => payEp[l] = epoch[AssetOf(l)]   \* SCHEDULED_PAYOUT_STALE_EPOCH

\* 7 (state form). A frozen allocation has no payout that can run; a transfer
\* sent before the freeze is flagged for a recall-or-arrival decision.
FrozenNotPayable ==
  \A l \in Lots : al[l] = "FROZEN" =>
    \/ pay[l] \in {"NONE", "HELD"}
    \/ (pay[l] = "SENT" /\ inFlightAtFreeze[l])

\* 9 (state form). A listable asset trades on the latest version the market has applied.
ListableOnAppliedVersion == \A a \in Assets : mkt[a] = "LISTABLE" => linked[a] = applied[a]

\* An asset whose evidence never changed is never stopped.
UnaffectedAssetListable == \A a \in Assets : applied[a] = 0 => mkt[a] = "LISTABLE"

\* 10. Every step was taken by a role allowed to make that change.
Authorized == last.role \in Allowed(last.act)

-----------------------------------------------------------------------------
(* Action properties: checked on every step.                               *)
Matched(l) == nMatch'[l] > nMatch[l]
Settled(l) == nSettle'[l] > nSettle[l]
Sent(l) == nSend'[l] > nSend[l]

\* 6. No match on a basis that a reflected evidence change has invalidated:
\* the asset is listable on its applied version, and the resting order and
\* the quote were made on that same version.
MatchOnCurrentBasis ==
  [][\A l \in Lots : Matched(l) =>
       LET a == AssetOf(l) IN
       /\ mkt[a] = "LISTABLE" /\ linked[a] = applied[a]
       /\ ordVer[l] = linked[a] /\ quote[a].ver = linked[a]]_vars

\* 7. No payout starts for a frozen allocation, a stopped asset, or on an old basis.
NoPayoutWhileFrozen ==
  [][\A l \in Lots : Sent(l) =>
       LET a == AssetOf(l) IN
       al[l] = "ACCRUED" /\ mkt[a] = "LISTABLE" /\ payVer[l] = linked[a]]_vars

\* 8. Final records never change: settled trades, paid payouts, released or
\* adjusted allocations.
FinalRecordsImmutable ==
  [][\A l \in Lots :
       /\ tr[l] = "SETTLED" => tr'[l] = "SETTLED"
       /\ pay[l] = "PAID" => pay'[l] = "PAID"
       /\ al[l] \in {"RELEASED", "ADJUSTED"} => al'[l] = al[l]]_vars

\* 9. Settlement finalises only on the basis it was matched or re-approved on,
\* and that basis is the applied version of a listable asset.
SettleOnCurrentBasis ==
  [][\A l \in Lots : Settled(l) =>
       LET a == AssetOf(l) IN
       stlVer[l] = linked[a] /\ mkt[a] = "LISTABLE" /\ linked[a] = applied[a]]_vars

\* 9. A suspended asset resumes only on a decision that reviewed the version
\* now applied, and found it eligible.
ResumeOnReviewedVersion ==
  [][\A a \in Assets : (mkt[a] = "SUSPENDED" /\ mkt'[a] = "LISTABLE") =>
       view[a] # NoView /\ view[a].ver = applied[a] /\ view[a].elig]_vars

-----------------------------------------------------------------------------
(* Liveness (checked with LiveSpec).                                       *)
\* A suspension always ends: the asset is resumed or delisted.
SuspensionEnds == \A a \in Assets : mkt[a] = "SUSPENDED" ~> mkt[a] \in {"LISTABLE", "DELISTED"}

\* Once the latest applied version is eligible, a suspended asset becomes listable again.
EligibleAssetResumes ==
  \A a \in Assets : (mkt[a] = "SUSPENDED" /\ applied[a] = MaxVer /\ appliedElig[a]) ~> mkt[a] = "LISTABLE"

\* A frozen allocation does not stay frozen: it is unfrozen, paid by an
\* earlier in-flight transfer, or adjusted.
FreezeEnds == \A l \in Lots : al[l] = "FROZEN" ~> al[l] \in {"ACCRUED", "RELEASED", "ADJUSTED"}

-----------------------------------------------------------------------------
\* Bounds for mutants whose counters could otherwise grow without limit.
Bounded == \A l \in Lots : nMatch[l] <= 2 /\ nSettle[l] <= 2 /\ nSend[l] <= 2
Symmetry == Permutations(Assets)
\* State fingerprint without `last`. No transition reads `last`, so merging states that
\* differ only in it is sound for every property except Authorized, which is checked
\* in a configuration without this view.
StateView == <<coreVars, inbox, knowVars, humanVars, lotVars, distVars, bookVars, histVars>>
=============================================================================
