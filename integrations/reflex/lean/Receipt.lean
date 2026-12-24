/- TMF: a small reference model for one ALREADY NOTIFIED dependency.
   A key uniquely denotes (worktree, session, target, dependency).
   Natural numbers are opaque identifiers for *verified* source snapshots and writes.
   Equality of the identifiers, trustworthy read/receipt classification and fresh
   single-use call identity are assumptions at the adapter boundary, not theorems.
   The host, filesystem and hashing library are not formalized. No mathlib needed. -/
namespace Receipt
abbrev Stamp := Nat
abbrev Key := Nat

structure Ticket where
  callId : Nat
  before : Stamp
  seen   : Stamp
  target : Stamp
  deriving DecidableEq, Repr

structure Result where
  ticket : Ticket
  ok     : Bool
  actual : Option Stamp
  current : Stamp
  allTargets : Bool
  deriving DecidableEq, Repr

structure State where
  basis  : Stamp
  readAt : Option Stamp := none
  keep   : Bool := false
  flight : Option Ticket := none
  deriving DecidableEq, Repr

def idle (b : Stamp) : State := { basis := b }

inductive Event where
  | notice
  | read (v : Stamp)
  | retain
  | submit (callId current target : Nat) (revised : Bool)
  | result (r : Result)
  | restart
  deriving Repr

def permit (s : State) (current : Stamp) (revised : Bool) : Prop :=
  s.readAt = some current ∧ (revised = true ∨ s.keep = true)

instance (s : State) (v : Stamp) (r : Bool) : Decidable (permit s v r) := by
  unfold permit
  infer_instance

def matchesReceipt (s : State) (r : Result) : Prop :=
  s.flight = some r.ticket ∧ s.basis = r.ticket.before ∧ r.ok = true ∧
  r.actual = some r.ticket.target ∧ r.current = r.ticket.seen ∧ r.allTargets = true

instance (s : State) (r : Result) : Decidable (matchesReceipt s r) := by
  unfold matchesReceipt
  infer_instance

def step (s : State) : Event → State
  | .notice | .restart => idle s.basis
  | .read v => {basis := s.basis, readAt := some v}
  | .retain => {s with keep := s.readAt.isSome}
  | .submit n v p revised =>
      { basis := s.basis,
        flight := if permit s v revised then some ⟨n, s.basis, v, p⟩ else none }
  | .result r =>
      if matchesReceipt s r then idle r.ticket.seen
      else if s.flight = some r.ticket then idle s.basis else s

def due (s : State) (disk : Stamp) : Prop := s.basis ≠ disk

theorem changes_only_with_matching_result (s : State) (e : Event)
    (h : (step s e).basis ≠ s.basis) :
    ∃ r, e = .result r ∧ matchesReceipt s r ∧ (step s e).basis = r.ticket.seen := by
  cases e with
  | result r =>
    by_cases hr : matchesReceipt s r
    · exact ⟨r, rfl, hr, by simp [step, hr, idle]⟩
    · by_cases hf : s.flight = some r.ticket <;> simp [step, hr, hf, idle] at h
  | _ => simp [step, idle] at h

theorem no_early_update (s : State) (e : Event)
    (h : ∀ r, e = .result r → ¬ matchesReceipt s r) :
    (step s e).basis = s.basis := by
  by_cases hb : (step s e).basis = s.basis
  · exact hb
  · obtain ⟨r, he, hr, _⟩ := changes_only_with_matching_result s e hb
    exact False.elim (h r he hr)

theorem stale_or_partial_cannot_commit (s : State) (r : Result)
    (h : r.ok = false ∨ r.actual ≠ some r.ticket.target ∨ r.current ≠ r.ticket.seen ∨
      r.allTargets = false ∨ s.flight ≠ some r.ticket ∨ s.basis ≠ r.ticket.before) :
    (step s (.result r)).basis = s.basis := by
  apply no_early_update
  intro other he
  cases he
  intro hmatch
  obtain ⟨a,b,c,d,e,f⟩ := hmatch
  simp [a,b,c,d,e,f] at h

theorem not_read_no_submit (s : State) (n v p : Nat) (revised : Bool)
    (h : s.readAt ≠ some v) :
    (step s (.submit n v p revised)).flight = none := by
  simp [step,permit,h]

theorem no_implicit_keep (s : State) (n v p : Nat) (h : s.keep = false) :
    (step s (.submit n v p false)).flight = none := by
  simp [step,permit,h]

theorem restart_preserves_and_forgets (s : State) :
    (step s .restart).basis = s.basis ∧ (step s .restart).readAt = none ∧
    (step s .restart).keep = false ∧ (step s .restart).flight = none := by
  simp [step,idle]

theorem stale_receipt_after_restart (s : State) (r : Result) :
    step (step s .restart) (.result r) = idle s.basis := by
  simp [step, idle, matchesReceipt]

theorem confirmed_clears_only_that_version (s : State) (r : Result) (h : matchesReceipt s r) (v : Stamp) :
    due (step s (.result r)) v ↔ r.ticket.seen ≠ v := by
  simp [due,step,h,idle]

theorem keep_and_confirm (before readV target id : Nat) :
    let t : Ticket := ⟨id,before,readV,target⟩
    let r : Result := ⟨t,true,some target,readV,true⟩
    let s := step (step (idle before) (.read readV)) .retain
    step (step s (.submit id readV target false)) (.result r) = idle readV := by
  simp [step, idle, permit, matchesReceipt]

abbrev Ledger := Key → State
def atKey (l : Ledger) (k : Key) (e : Event) : Ledger :=
  fun other => if k = other then step (l k) e else l other

theorem other_key_unchanged (l : Ledger) (k other : Key) (e : Event) (h : k ≠ other) :
    atKey l k e other = l other := by simp [atKey,h]

def unconfirmed : Event → Prop
  | .result r => r.ok = false ∨ r.actual ≠ some r.ticket.target ∨
                 r.current ≠ r.ticket.seen ∨ r.allTargets = false
  | _ => True

theorem no_success_history (es : List Event) (s : State) (h : ∀ e ∈ es, unconfirmed e) :
    (es.foldl step s).basis = s.basis := by
  induction es generalizing s with
  | nil => rfl
  | cons e es ih =>
    have first := h e (by simp)
    have rest : ∀ v ∈ es, unconfirmed v := by
      intro v hv
      exact h v (by simp [hv])
    rw [List.foldl_cons, ih _ rest]
    cases e with
    | result r =>
      apply stale_or_partial_cannot_commit
      unfold unconfirmed at first
      rcases first with h1 | h2 | h3 | h4
      · exact .inl h1
      · exact .inr (.inl h2)
      · exact .inr (.inr (.inl h3))
      · exact .inr (.inr (.inr (.inl h4)))
    | _ => rfl

-- An independent adapter supplies the observed, durable *per-target* basis after
-- each event. This does not infer authority from a successful return string.
def checkTrace (s : State) : List (Event × Nat) → Bool
  | [] => true
  | (e,b) :: tail =>
    let s' := step s e
    (s'.basis == b) && checkTrace s' tail
end Receipt

#print axioms Receipt.no_success_history
#print axioms Receipt.changes_only_with_matching_result
#print axioms Receipt.other_key_unchanged
#print axioms Receipt.confirmed_clears_only_that_version

namespace Receipt
-- The same history with an early or late basis transition must be rejected.
-- 1,2 = before/seen; 3 = requested postimage; 4 = different disk contents.
def demonstration (afterKeep afterMismatch afterSuccess : Nat) :=
  checkTrace (idle 1) [
    (.notice,1), (.read 2,1), (.retain,afterKeep), (.submit 17 2 3 false,1),
    (.result ⟨⟨17,1,2,3⟩,true,some 4,2,true⟩,afterMismatch), (.restart,1),
    (.notice,1), (.read 2,1), (.retain,1), (.submit 18 2 3 false,1),
    (.result ⟨⟨18,1,2,3⟩,true,some 3,2,true⟩,afterSuccess), (.restart,2)]

example : demonstration 1 1 2 = true := by decide
example : demonstration 2 1 2 = false := by decide
example : demonstration 1 2 2 = false := by decide
example : demonstration 1 1 1 = false := by decide
end Receipt
