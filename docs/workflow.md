# How Seatkeeper works

The diagrams use Mermaid, which GitHub renders in place. To set the system up, see [HOWTO](HOWTO.md).

## Attendee requests

Each Slack workflow appends one row to its own request tab and at once tells the attendee that the result will follow.
The timer processes new rows every 5 minutes.

```mermaid
flowchart TD
    A[Attendee runs a Slack workflow] --> B[Slack appends a row to a request tab]
    B --> C[Slack sends an acknowledgment message]
    B --> D[5-minute timer starts a run]
    D --> E[Under the script lock: read the rows not processed before]
    E --> F{Row readable?}
    F -- no --> G[Record REJECTED, send nothing]
    F -- yes --> H{Which tab?}
    H -- Registration requests --> R[Registration]
    H -- Cancellation requests --> X[Cancellation]
    H -- Status requests --> S[Reply with the attendee's status]
```

Registrations and cancellations are applied in the order the workflows started. Status requests are answered after
them.

## Registration

```mermaid
flowchart TD
    A[Registration row] --> B{Attendee already has an active reservation?}
    B -- yes --> C[Keep it, and reply with its status]
    B -- no --> D{Confirmed plus checked-in below capacity?}
    D -- yes --> E[Save CONFIRMED]
    D -- no --> F[Save WAITLISTED]
```

An active reservation is one that is `CONFIRMED`, `WAITLISTED`, or `CHECKED_IN`.

## Cancellation

An attendee cancels with the cancellation workflow. The owner cancels by selecting a row in `Reservations` and running
**Seatkeeper → Cancel selected reservation**.

```mermaid
flowchart TD
    A[Cancellation] --> B{Reservation status}
    B -- CONFIRMED or WAITLISTED --> C[Save CANCELLED]
    B -- CHECKED_IN --> D[Refuse]
    B -- none or already cancelled --> E[Change nothing]
    C --> F{Seat free and someone waitlisted?}
    F -- yes --> G[Promote the earliest waitlisted to CONFIRMED]
    F -- no --> H[Done]
```

A cancellation from the workflow is always answered by message, including a refusal. A refusal from the menu appears
in a popup. A workflow cancellation applies only to a reservation made no later than the cancellation request.

## Messages

The Slack app bot sends every result message. Messages caused by a menu action go out on the next timer run.

```mermaid
flowchart TD
    A[Message pending] --> B[Under the script lock: claim one message]
    B --> C[Outside the lock: send the Slack DM]
    C --> D{Delivered?}
    D -- yes --> E[Record SENT]
    D -- no --> F[Record FAILED, cell turns red]
    F --> G[Owner runs Retry failed Slack messages]
    G --> A
```

## Check-in at the door

```mermaid
flowchart TD
    A[Staff opens their personal link on a phone] --> B{Link valid?}
    B -- no --> C[Show no event or attendee data]
    B -- yes --> J{Check-in opened by the owner?}
    J -- no --> K[Show Check-in is not open]
    J -- yes --> D[Search by name]
    D --> E{Reservation status}
    E -- CONFIRMED --> F[Tap Check in and confirm]
    F --> G[Save CHECKED_IN with the time and the staff name]
    E -- CHECKED_IN --> H[Show when and by whom]
    E -- WAITLISTED or CANCELLED --> I[Show Not admitted]
```

The page checks the link again on every search and check-in. Check-in sends no message. The owner can also check
someone in by selecting their row and running **Seatkeeper → Check in selected reservation**.
