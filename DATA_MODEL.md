# Data Model — Firestore

## Collections

```
/admins/{uid}

/leaders/{uid}

/camps/{campId}
  /subGroups/{subGroupId}
  /roomTypes/{roomTypeId}
  /rooms/{roomId}
  /participants/{participantId}
  /paymentBatches/{batchId}
  /allocations/{allocationId}
  /tickets/{ticketId}
  /smsLog/{logId}
```

## Document shapes

### `admins/{uid}`
```ts
{
  email: string;
  displayName?: string;
  createdAt: Timestamp;
}
```

### `leaders/{uid}`
```ts
{
  email: string;
  displayName?: string;
  campId: string;             // which camp this leader belongs to
  subGroupId: string;         // which sub-group they lead — exactly one for v1
  subGroupName: string;       // denormalized
  active: boolean;            // admin can deactivate without deleting
  createdAt: Timestamp;
  createdBy: string;          // admin uid who provisioned them
  updatedAt: Timestamp;
  updatedBy?: string;         // admin uid (provision/deactivate/reactivate); absent for the leader's own lastLoginAt write
  lastLoginAt?: Timestamp;    // updated on successful login
}
```
Separate role and collection from `/admins/{uid}` — never merged or migrated. One leader per sub-group is enforced at write time (the create path checks no other `active: true` leader exists for that sub-group), not via schema — deactivated leaders don't block provisioning a replacement.

Created exclusively by the `provisionLeader` Cloud Function — same "Admin SDK bypasses rules, client never writes directly" pattern as `adminAddParticipant`/`leaderRegisterParticipant`. The function:
- Verifies the caller is an admin (`/admins/{caller.uid}` exists)
- Looks up the Firebase Auth user by email, or creates one if none exists
- Re-checks the one-active-leader-per-sub-group rule server-side (the client's sub-group picker exclusion is UX only)
- Rejects if the resolved uid already has an `/admins/{uid}` doc (prevents the admin/leader collision `useUserRole()` warns about)
- Creates or re-provisions `/leaders/{uid}`, then triggers Firebase's hosted password-reset email so the leader sets their own password

Deactivate/reactivate goes through the `setLeaderActive` Cloud Function, not a direct client write. (Earlier version of this doc claimed reactivation was "a simple flip with no provisioning logic to protect server-side" — that was wrong: reactivating a leader is the same one-active-leader-per-sub-group hazard as creating one, since both result in an extra `active: true` leader for a sub-group. A real instance of this — two leaders active on the same sub-group via deactivate → provision replacement → reactivate original — was the bug that caught it.) `setLeaderActive`:
- Verifies the caller is an admin
- On `active: true`, re-runs the exact same other-active-leader query `provisionLeader` does, scoped to the target leader's `subGroupId`, and rejects if one exists
- On `active: false`, no check needed — writes directly
- Firestore rules block any other direct client `update` on `/leaders/{uid}` for admins; leaders may still self-update only their own `lastLoginAt`.

### `camps/{campId}`
```ts
{
  name: string;
  location: string;
  startDate: Timestamp;
  endDate: Timestamp;
  description?: string;
  imageUrl?: string;
  minAge?: number;
  maxAge?: number;
  maxParticipants?: number;
  currency: string;                // "GHS" default
  registrationOpen: boolean;
  smsSettings?: SmsSettings;       // room-assignment texts — see smsLog section
  createdAt: Timestamp;
  createdBy: string;
  updatedAt: Timestamp;
  updatedBy?: string;
}

interface SmsSettings {
  enabled: boolean;                 // kill switch — absent/false means OFF (opt-in, no surprise sends/cost)
  senderId?: string;                // default 'FLGALATIANS' if absent; max 11 chars per BMS
  assignedTemplate?: string;        // default: "Hi {FirstName}, you've been assigned to Room {RoomNumber} for {CampName}. See you there!"
  changedTemplate?: string;         // default: "Hi {FirstName}, your room for {CampName} has changed. You're now in Room {RoomNumber}."
}
```

### `camps/{campId}/subGroups/{subGroupId}`
```ts
{
  name: string;
  order: number;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}
```

### `camps/{campId}/roomTypes/{roomTypeId}`
```ts
{
  name: string;
  price: number;
  defaultCapacity: number;         // typically 1, 2, 4, 20, etc.
  allowOverbook: boolean;
  order: number;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}
```
No mixed-gender flag. Couple rooms and 24 Houses-style rooms use `defaultCapacity: 1` — only the registrant is in the system; the spouse/family is outside our view.

### `camps/{campId}/rooms/{roomId}`
```ts
{
  number: string;
  roomTypeId: string;
  roomTypeName: string;
  gender: 'M' | 'F';
  capacity: number;
  currentOccupancy: number;
  notes?: string;
  createdAt: Timestamp;
  createdBy: string;
  updatedAt: Timestamp;
  updatedBy?: string;
}
```

### `camps/{campId}/participants/{participantId}`
```ts
{
  // Identity (form fields)
  fullName: string;
  phone: string;
  email?: string;
  gender: 'M' | 'F';
  dateOfBirth?: Timestamp;
  age?: number;
  // NOTE: emergency contact fields REMOVED.

  // Sub-group
  subGroupId: string;
  subGroupName: string;

  // Room type preference
  roomTypePreferenceId: string;
  roomTypePreferenceName: string;
  feeOwed: number;

  // Tags (multi, admin-managed post-registration)
  tags: string[];                  // default []

  // States
  registrationState: 'REGISTERED' | 'CANCELLED';
  checkInState: 'NOT_ARRIVED' | 'ARRIVED';
  // paymentState DERIVED — not stored.

  // Room assignment
  roomId?: string;
  roomNumber?: string;
  roomAssignedBy?: string;
  roomAssignedAt?: Timestamp;

  // Cached payment total — admin-confirmed only; never written by leaders directly.
  // Updated only when admin reconciles/confirms a leader's payment claims (5b-ii).
  amountPaid: number;              // default 0

  // ── Claim layer (5b-i) ────────────────────────────────────────────────────
  // A leader marks paymentClaimed: true to assert "this person has paid me."
  // This is a pre-confirmation signal ONLY. It does NOT affect amountPaid,
  // paymentState, or rooming eligibility. Admin confirmation (5b-ii) is the
  // step that reads these claims and actually updates amountPaid.
  //
  // Design constraint: claim is binary (no amount) because the leader knows
  // who paid, not how much — the batch lump-sum amount is reconciled centrally.
  //
  // The old CSV-allocation model (leader fills amountPaid per row, admin
  // uploads) is superseded by this claim layer. See PAYMENTS_SPEC.md.
  paymentClaimed?: boolean;        // default absent / false
  claimedBy?: string;              // leader uid who set the claim
  claimedAt?: Timestamp;           // set on claim, cleared (field deleted) on unclaim

  // ── Confirmation layer (5b-ii) ────────────────────────────────────────────
  // Set atomically by reconcileAndConfirm when admin reconciles a CLEAN match:
  //   Σ feeOwed of claimed-unconfirmed participants === batch.amountReceived.
  // Sets amountPaid = feeOwed → derivePaymentState returns PAID → rooming unlocks.
  // Presence of confirmedBatchId means this participant is locked to that batch.
  // Un-confirming confirmed participants is out of scope for v1 (Phase 2).
  confirmedAt?: Timestamp;
  confirmedBy?: string;            // admin email or uid
  confirmedBatchId?: string;       // batch that triggered the confirmation

  // Audit-only override flag
  // Set when admin assigns a room to a non-PAID/WAIVED participant.
  // Visible in UI as a red banner and counted on dashboard.
  roomedWithoutFullPayment: boolean;
  roomedWithoutFullPaymentNote?: string;

  // Audit-only override flag — different from roomedWithoutFullPayment.
  // Set when admin assigns a room whose TYPE differs from roomTypePreferenceId
  // (their registered type was unavailable). Does NOT imply a fee or type
  // change — roomTypePreferenceId/Name and feeOwed are untouched by this path.
  // roomedInDifferentTypeFrom snapshots the type name at override time, so it
  // stays accurate even if a later "Change Room Type" changes roomTypePreferenceName.
  // Visible in UI as an amber banner/badge (informational, not Alert Red) and
  // counted on dashboard.
  roomedInDifferentType?: boolean;
  roomedInDifferentTypeNote?: string;
  roomedInDifferentTypeFrom?: string;

  // Check-in audit
  checkedInBy?: string;
  checkedInAt?: Timestamp;

  // Camp-exit tag return — mirrors the check-in audit pattern above exactly.
  // No fine amounts/money here; fines for unreturned tags are handled
  // off-system. Admin-only action (leaders never see this).
  tagReturned?: boolean;       // default absent / false
  tagReturnedAt?: Timestamp;
  tagReturnedBy?: string;      // admin uid

  // Source: admin uid for admin-side add, leader uid for the leader-scoped
  // flow. 'self' is historical only — written by the now-removed public
  // self-select form; existing participants from before the leader-auth
  // pivot may still have it, but no current code path produces it.
  source: 'self' | string;         // 'self' (historical), admin uid, or leader uid

  // General
  notes?: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  updatedBy?: string;
}
```

**Deriving `paymentState`:**
- `feeOwed === 0` → `WAIVED`
- `amountPaid >= feeOwed` → `PAID`
- `0 < amountPaid < feeOwed` → `PARTIAL`
- else → `PENDING`

### `camps/{campId}/paymentBatches/{batchId}`
```ts
{
  referenceCode: string;           // e.g. "GALATIAN-007"
  subGroupId: string;
  subGroupName: string;
  amountReceived: number;
  amountAllocated: number;         // set to amountReceived on clean confirm; 0 on variance path
  method: 'MOMO' | 'CASH' | 'BANK' | 'OTHER';
  externalReference?: string;
  receivedAt: Timestamp;
  receivedBy: string;
  notes?: string;
  status: 'OPEN' | 'RECONCILED';
  // INVARIANT: varianceAcknowledged resets to false in the SAME write whenever
  // a batch transitions from RECONCILED back to OPEN (reopen or void-triggered flip).
  // It must never be stale-true on an OPEN batch.
  varianceAcknowledged: boolean;
  varianceNote?: string;           // required when varianceAcknowledged: true
  reopenedAt?: Timestamp;          // set when batch is explicitly reopened
  reopenedBy?: string;
  receiptImageUrls?: BatchReceipt[]; // MoMo/cash handover screenshots, for audit/reference — see Storage section
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

interface BatchReceipt {
  url: string;          // download URL
  storagePath: string;  // Storage object path — needed to delete the object on removal
  uploadedBy: string;
  uploadedAt: Timestamp;
}
```

### `camps/{campId}/allocations/{allocationId}`
```ts
{
  batchId: string;
  participantId: string;
  participantName: string;
  amount: number;
  createdAt: Timestamp;
  createdBy: string;
  voided: boolean;
  voidedBy?: string;
  voidedAt?: Timestamp;
  voidReason?: string;
}
```

### `camps/{campId}/tickets/{ticketId}`
```ts
{
  roomId: string;                  // always tied to a room
  roomNumber: string;              // denormalized
  roomTypeName: string;            // denormalized

  title: string;                   // e.g. "Leaking tap in bathroom"
  description: string;

  status: 'OPEN' | 'REPORTED' | 'FIXED_PENDING_CHECK' | 'CLOSED';
  // Append-only audit trail — one entry per status transition, in order.
  // Powers "reported on X, fixed on Y" without a separate collection.
  statusHistory: TicketStatusEvent[];

  // Free-form update log ("facilities said Thursday"), separate from the
  // status trail so a note can be added without forcing a status change.
  notes: TicketNote[];             // default []

  imageUrls?: TicketImage[];       // photo(s) of the issue and/or the fix — see Storage section

  createdAt: Timestamp;
  createdBy: string;               // admin uid
  updatedAt: Timestamp;
  updatedBy: string;                // admin uid
}

interface TicketStatusEvent {
  status: 'OPEN' | 'REPORTED' | 'FIXED_PENDING_CHECK' | 'CLOSED';
  at: Timestamp;
  by: string;                       // admin uid
}

interface TicketNote {
  text: string;
  at: Timestamp;
  by: string;                       // admin uid
}

// Same shape as BatchReceipt (payments) — one shared StoredImage type
// (src/lib/imageUpload.ts) backs both, so there's a single upload/compress/
// delete implementation rather than two diverging ones.
interface TicketImage {
  url: string;          // download URL
  storagePath: string;  // Storage object path — needed to delete the object on removal
  uploadedBy: string;
  uploadedAt: Timestamp;
}
```
Internal only — admins log these while walking the venue; never coordinator- or public-facing. `statusHistory[0]` is always the OPEN entry written at creation, so age and "reported on X, fixed on Y" both read off the same array with no separate creation timestamp logic. Reopening (`FIXED_PENDING_CHECK` or `CLOSED` → `OPEN`) appends a new `OPEN` entry rather than truncating history — the trail stays append-only.

### `camps/{campId}/smsLog/{logId}`
```ts
{
  participantId: string;
  phone: string;                   // as stored on the participant at send time
  normalizedPhone?: string;        // local-format number actually sent to BMS (0XXXXXXXXX); absent for SKIPPED-before-normalization
  message: string;                 // fully rendered text (placeholders already substituted)
  trigger: 'ROOM_ASSIGNED' | 'ROOM_CHANGED' | string;  // string-extensible for future triggers (broadcasts, payment reminders)
  status: 'PENDING' | 'SENT' | 'FAILED' | 'SKIPPED';
  reason?: string;                 // SKIPPED only — e.g. "Missing or invalid phone number", "SMS disabled for camp (kill switch)"
  providerResponse?: unknown;      // raw BMS response body, success or error
  providerError?: string;          // FAILED only — short error message
  creditLeft?: number;             // from BMS's summary.credit_left, when the provider returned one — tracks wallet balance trend/cost over time
  triggeredBy: string;             // 'system' for trigger-initiated sends; uid/email for future manual sends
  devRedirected?: boolean;         // true only when SMS_DEV_OVERRIDE_PHONE redirected this send under the Functions Emulator — see functions/src/sms/devOverride.ts
  devRedirectedFrom?: string;      // the normalized number that would have received it, when devRedirected is true
  createdAt: Timestamp;
}
```
Written exclusively by Cloud Functions (Admin SDK) — `onRoomAssigned` today, and any future SMS feature (broadcasts, payment reminders) through the same `sendSms` service (`functions/src/sms/smsService.ts`). Admin-only read; no client write path.

**Idempotency:** the doc id is the Firestore trigger's `event.id` for trigger-initiated sends — a duplicate delivery of the same event hits `.create()` on an existing doc, throws `ALREADY_EXISTS`, and the send is skipped before the provider is ever called. This is what makes "assignment triggers exactly one send; re-saving the same assignment sends nothing" hold even under Cloud Functions' at-least-once delivery.

**Trigger rule (`onRoomAssigned`, `functions/src/onRoomAssigned.ts`):** an `onDocumentUpdated` trigger on `camps/{campId}/participants/{participantId}` compares `before.roomId` vs `after.roomId`. Fires only when `after.roomId` is set AND differs from `before.roomId` — a no-op resave (unchanged `roomId`) or an unassign (`roomId` cleared) does not fire. `ROOM_ASSIGNED` when `before.roomId` was empty, `ROOM_CHANGED` when it held a different room. Assignment always happens first (client-side transaction in `participantService.ts`) — the trigger only fires after that write commits, so an SMS failure can never block or roll back rooming.

**Phone format:** BMS Africa (mnotify) accepts Ghana local format on `/sms/quick` requests — `0XXXXXXXXX`, not `+233...` or `233...` (see `functions/src/sms/normalizePhone.ts`). Participants are stored as `+233XXXXXXXXX`; invalid/unparseable numbers are logged `SKIPPED`, never block the assignment.

## Key derivations

### Registration gating by reconciliation
Query, scoped to a sub-group:
```
batches where subGroupId === target AND status === 'OPEN' AND (amountReceived - amountAllocated) > 0
```
If any results, block submission with the council-leader message. Otherwise, allow.

The gate lives entirely in **`leaderRegisterParticipant`** now. There is no sub-group picker — `subGroupId` comes from the caller's own `/leaders/{uid}` doc, so the gate can only ever apply to the leader's own sub-group. Scoped automatically by the auth boundary, not a client-supplied value.

Bypassed by **admin-side "Add Participant"** (`adminAddParticipant`) by design — the admin escape hatch skips this check entirely.

The public self-select flow (`/r/:campId`, `registerParticipant`) — which had its own, client-trusting copy of this gate — was retired and fully removed from the codebase in the post-Day-C cleanup. Leader-auth registration is the sole registration path. `paymentBatches` itself still has no UI yet (Payments is still a placeholder), so this gate is wired up and correct but inert — it can't block anything until batch documents actually exist.

### Override flag on room assignment
When admin clicks Assign Room and the participant's derived `paymentState` is `PENDING` or `PARTIAL`:
- Show confirmation modal: "This participant has not paid in full. Assigning anyway requires a reason."
- Required text input for reason
- On confirm, set `roomedWithoutFullPayment: true` and store the reason
- All other transaction steps proceed normally

If a later payment moves them to PAID, the flag stays `true` (for audit). To clear it, admin must manually unset (or it persists as an "was once short" indicator — design choice).

### Different-type override on room assignment
The room picker defaults to the participant's `roomTypePreferenceId` (gender always enforced). Admins can widen it with a "Show all room types" toggle when the registered type is unavailable. When the admin assigns a room whose type differs from `roomTypePreferenceId`:
- Show confirmation: "{Name} registered for {RegisteredType} but Room {Number} is a {ActualType}. Assign anyway?"
- Required text input for reason
- On confirm, set `roomedInDifferentType: true`, `roomedInDifferentTypeNote: {reason}`, `roomedInDifferentTypeFrom: {registeredTypeName}`
- `roomTypePreferenceId`, `roomTypePreferenceName`, and `feeOwed` are NEVER touched — this is an operational placement, not a fee change, so the confirmed-payment room-type-change lock is irrelevant here (no room-type field is written)
- All other transaction steps proceed normally, and this stacks independently with the payment override above (a PENDING participant roomed in a different type gets both flags)

This flag has no "clear" action in v1 — it's a permanent placement record, unlike the payment override which can be marked resolved.

## Transactions (unchanged from prior spec)
- Creating allocations from CSV upload — see PAYMENTS_SPEC.md
- Voiding allocations
- Assigning rooms
- Changing room type (recomputes feeOwed)

## Security rules

### `paymentBatches` — admin full access; leaders may list their own sub-group's batches
```
match /camps/{campId}/paymentBatches/{batchId} {
  allow read, write: if isAdmin();
  // Leaders may list/get batches for their own sub-group only (UX gate pre-check).
  // The authoritative gate is leaderRegisterParticipant (Admin SDK, bypasses rules).
  allow get, list: if isActiveLeader()
      && leaderDoc().data.campId == campId
      && resource.data.subGroupId == leaderDoc().data.subGroupId;
}
```
Leaders need read access so the leader registration page can check `isSubGroupGated()` before rendering the form — a UX pre-check that mirrors the server-side gate. The client query MUST filter on `subGroupId` for `list` to be proven correct by Firestore. Writes remain admin-only; leader reads do not expose other sub-groups' batches.

### Leader-scoped participant reads (leader-auth pivot)
```
match /camps/{campId}/participants/{participantId} {
  allow get, list: if isActiveLeader()
      && leaderDoc().data.campId == campId
      && resource.data.subGroupId == leaderDoc().data.subGroupId;
}
```
A leader can read participants only within their own camp and own sub-group. For `list`, Firestore requires the query itself to filter on `subGroupId` for the rule to provably hold — an unscoped query is rejected outright. No leader-facing list UI consumes this yet (Day C only ships the registration form); this is foundation for a future leader view, same pattern as shipping role detection (Day A) ahead of the admin leader-management UI (Day B). `create` stays `if false` for everyone, including leaders — all participant writes go through Cloud Functions.

### `tickets` — admin-only, all operations
```
match /camps/{campId}/tickets/{ticketId} {
  allow read, write: if isAdmin();
}
```
No coordinator/leader access, no public access — facility issues are an internal ops concern only. Mirrors `rooms`' admin-only shape rather than `participants`'/`paymentBatches`' leader-scoped read rules, since there's no leader-facing use case to carve out.

All other rules unchanged from prior spec.

## Firebase Storage — image attachments

Both batch receipts and ticket photos live in Firebase Storage, not Firestore — only the download URL + metadata are stored on the owning doc (`receiptImageUrls` / `imageUrls`, above). One shared client-side implementation handles both: `src/lib/imageUpload.ts` (compress, upload/progress, delete) and `src/components/ImageAttachments.tsx` (thumbnail grid, retry, lightbox, remove) — a single upload path, not two diverging ones.

Path convention (folder mirrors the doc's own path):
```
camps/{campId}/batches/{batchId}/receipts/{fileName}
camps/{campId}/tickets/{ticketId}/images/{fileName}
```

`storage.rules` mirrors the `isAdmin()` pattern from `firestore.rules` via a cross-service `firestore.exists()` call (Storage rules have no admin registry of their own):
```
match /camps/{campId}/batches/{batchId}/receipts/{fileName} {
  allow read: if isAdmin();
  allow create: if isAdmin()
      && request.resource.size < 10 * 1024 * 1024
      && request.resource.contentType.matches('image/.*');
  allow delete: if isAdmin();
}

match /camps/{campId}/tickets/{ticketId}/images/{fileName} {
  allow read: if isAdmin();
  allow create: if isAdmin()
      && request.resource.size < 10 * 1024 * 1024
      && request.resource.contentType.matches('image/.*');
  allow delete: if isAdmin();
}
```
Both admin-only, matching their Firestore collections (`paymentBatches` — financial records; `tickets` — internal ops). Not public, not coordinator/leader-accessible. Everything outside these paths is denied by default.

### `smsLog` — admin read-only, no client writes
```
match /camps/{campId}/smsLog/{logId} {
  allow read: if isAdmin();
  allow write: if false;
}
```
Even admins cannot write directly — every entry is a byproduct of `sendSms()` running under the Admin SDK, which bypasses rules entirely. `write: if false` closes off any direct-client write path, matching the "financial/audit record" treatment given to `allocations`.

**Note for later:** if a facilities-facing view is ever added, ticket images would need their own read rule (facilities isn't `isAdmin()`) — the path is already scoped per-camp/per-ticket so that's a rule change, not a data migration. Not built now; v1 has no facilities-facing surface at all.

## CSV formats unchanged
Roster: `participantId, fullName, phone, roomTypePreference, feeOwed, amountPaid`
Returned: same shape; only `participantId` and `amountPaid` are read.
