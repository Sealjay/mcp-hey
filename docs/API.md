# Hey.com API Reference

This document describes the reverse-engineered Hey.com web API endpoints used by mcp-hey.

> **Warning**: This API is reverse-engineered and may change without notice. Keep this documentation current as you discover changes.

## Table of Contents

- [Base Configuration](#base-configuration)
- [Authentication](#authentication)
- [Required Headers](#required-headers)
- [CSRF Protection](#csrf-protection)
- [Rate Limiting](#rate-limiting)
- [Endpoints](#endpoints)
  - [Reading Emails](#reading-emails)
  - [Inbox Views](#inbox-views)
  - [Search](#search)
  - [Sending Emails](#sending-emails)
  - [Organisation](#organisation)
  - [Thread Status](#thread-status)
  - [Labels](#labels)
  - [Collections](#collections)
- [HTML Response Structure](#html-response-structure)
- [Session Management](#session-management)
- [Known Issues](#known-issues)
- [Changelog](#changelog)

---

## Base Configuration

```
Base URL: https://app.hey.com
Compose Page: /messages/new
```

---

## Authentication

Hey.com uses session-based authentication with cookies:

| Cookie          | Purpose                                           |
| --------------- | ------------------------------------------------- |
| `session_token` | Main session cookie (Rails signed cookie)         |
| `device_token`  | Device identification token (Rails signed cookie) |
| `x_user_agent`  | User agent string                                 |
| `time_zone`     | User's timezone                                   |
| `color_scheme`  | UI theme preference                               |

> **Note**: Cookie names changed from `_hey_session` to `session_token` as of late 2025. The auth helper extracts all Hey.com cookies automatically.

---

## Required Headers

All requests must include browser-realistic headers to avoid detection:

```http
Host: app.hey.com
sec-ch-ua: "Chromium";v="125", "Google Chrome";v="125"
sec-ch-ua-mobile: ?0
sec-ch-ua-platform: "macOS"
User-Agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36
Accept: text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8
Sec-Fetch-Site: same-origin
Sec-Fetch-Mode: navigate
Sec-Fetch-User: ?1
Sec-Fetch-Dest: document
Accept-Encoding: gzip, deflate, br
Accept-Language: en-GB,en;q=0.9
Cookie: [session cookies]
```

---

## CSRF Protection

Write operations (POST, PUT, DELETE) require a CSRF token from the HTML meta tag:

```html
<meta name="csrf-token" content="[token]">
```

Include in requests as header: `X-CSRF-Token: [token]`

---

## Rate Limiting

Response headers indicate rate limit status:

| Header                  | Description                          |
| ----------------------- | ------------------------------------ |
| `x-ratelimit-limit`     | Maximum requests allowed             |
| `x-ratelimit-remaining` | Requests remaining in current window |
| `x-ratelimit-reset`     | Unix timestamp when limit resets     |

**Best practices:**

- Add delays when `remaining < 50`
- Wait until `reset` timestamp when `remaining = 0`

---

## Hey.com View Model

Hey.com organizes email differently from traditional email clients. Instead of folders or archives, it uses a triage-based system:

### Primary Views

| View            | Endpoint       | Purpose                                           |
| --------------- | -------------- | ------------------------------------------------- |
| **Imbox**       | `/imbox`       | Important emails from approved senders            |
| **The Feed**    | `/feedbox`     | Newsletters, marketing, and notifications         |
| **Paper Trail** | `/paper_trail` | Receipts, confirmations, and transactional emails |

### Working Stacks

| Stack           | Endpoint       | Purpose                                      |
| --------------- | -------------- | -------------------------------------------- |
| **Set Aside**   | `/set_aside`   | Temporary holding area for emails to revisit |
| **Reply Later** | `/reply_later` | Emails that need a response                  |

### Access Control

| View         | Endpoint          | Purpose                          |
| ------------ | ----------------- | -------------------------------- |
| **Screener** | `/clearances`     | New senders waiting for approval |
| **Trash**    | `/topics/trash`   | Deleted emails                   |
| **Spam**     | `/topics/spam`    | Spam-marked emails               |
| **Drafts**   | `/entries/drafts` | Unsent email drafts              |
| **Sent**     | `/sent`           | Emails you've sent               |

### Key Concepts

1. **No Archive**: Hey.com doesn't have a traditional archive. Once processed, emails remain in their primary view (Imbox/Feed/Paper Trail) until deleted.

2. **Screener First**: New senders must be approved via the Screener before their emails appear in primary views.

3. **View Assignment**: When screening in a sender, you choose which view their emails go to (Imbox, Feed, or Paper Trail).

4. **Bubble Up**: Emails in Set Aside can be scheduled to "bubble up" (reappear in Imbox) at a future time.

---

## Endpoints

### Reading Emails

#### GET /postings/{id}

Get a single email posting/entry (primary endpoint for viewing individual emails).

| Parameter | Type   | Location | Description |
| --------- | ------ | -------- | ----------- |
| `id`      | string | path     | Posting ID  |

**Response:** HTML page with email content

> **Note**: This endpoint works for standard emails. For Paper Trail bundle emails, use `/postings/{id}/bundles/unseen` instead.

---

#### GET /postings/{id}/bundles/unseen

Get a Paper Trail bundle (grouped transactional emails from the same sender).

| Parameter | Type   | Location | Description |
| --------- | ------ | -------- | ----------- |
| `id`      | string | path     | Posting ID  |

**Response:** HTML page with bundle content (multiple emails grouped together)

**When to use:** Paper Trail emails from high-volume senders (e.g., Wise, Amazon, banks) are grouped into "bundles". These have:

- Link format `/postings/{id}/bundles/unseen` in the Paper Trail list
- No `topicId` (only `postingId`)
- Page title like "New From [Sender]"

**How to detect:** Check the `href` attribute in Paper Trail listings - if it contains `/bundles/`, use this endpoint.

---

#### GET /topics/{id}

Get an email thread (conversation).

| Parameter | Type   | Location | Description     |
| --------- | ------ | -------- | --------------- |
| `id`      | string | path     | Topic/Thread ID |

**Response:** HTML page with email thread content

---

#### GET /messages/{id}

Get a single email message.

| Parameter | Type   | Location | Description |
| --------- | ------ | -------- | ----------- |
| `id`      | string | path     | Message ID  |

**Response:** HTML page with email content

---

#### GET /messages/{id}.text

Get a single email message in RFC822 text format. The response is a full
multipart MIME source: any attachments are inlined as base64 (or
quoted-printable) parts beneath the textual body. Calendar invites appear as
`Content-Type: text/calendar` parts (often within `multipart/alternative`).

| Parameter | Type   | Location | Description |
| --------- | ------ | -------- | ----------- |
| `id`      | string | path     | Message ID  |

**Response:** RFC822 plain text email source (headers + multipart body).

> **Note**: Used by `hey_read_email` (for attachment metadata),
> `hey_download_attachment` and `hey_get_calendar_invite`. Only `messageId`
> route resolves; topic/posting/entry IDs are not valid here.

---

### Inbox Views

#### Pagination

Listing views (`/imbox`, `/feedbox`, `/paper_trail`, …) use **opaque base64 keyset cursors**, not integer page numbers. Sending `?page=2` is silently ignored — Hey returns the first page again.

Each response embeds the next page's cursor as a link:

```html
<a href="/?page=<base64-token>" rel="next">…</a>
```

Decoded, the token looks like `{"page_number":2,"values":{"seen":"bubbled_up","observed_at":"<ts>","id":<id>}}`. To page through a view, follow the embedded `/?page=<token>` link from each response rather than incrementing a number. The first page typically returns ~30 rows; subsequent cursor pages ~10.

#### Unread (unseen) detection

Listing views do **not** flag unread items with a `posting--unread` class (that
class no longer exists in Hey's markup). Each unseen posting instead carries a
screen-reader marker element inside its `article.posting` block:

```html
<span class="u-for-screen-reader" id="unseen_posting_<postingId>">Unseen</span>
```

A posting is unread iff that marker is present; read postings omit it. The
per-item marker is the broad "never opened" signal — every accumulated unseen
posting carries one.

##### New ("Power Through") count vs. unread backlog

Hey's _new_ count (what the UI surfaces as "New for you" / "Power Through New")
is **not** derivable from the `/imbox` first page — that page renders only the
bubbled-up section. Fetch the dedicated view instead:

```
GET /imbox/unseen
```

It declares its size via `data-list-size-value` (no pagination), e.g.
`data-list-size-value="8"`. A plain GET is **read-only** — it does not mark
anything seen (verified: the count is stable across repeated GETs). Only
_advancing through_ the messages in that view marks them seen. `hey_imbox_summary`
uses this view for `newCount`.

This "new" count (small, current arrivals) is distinct from the total
never-opened backlog counted via the per-item `unseen_posting_` marker, which can
be far larger.

#### GET /imbox

List emails in the Imbox (important emails).

| Parameter | Type   | Location | Description                                                                              |
| --------- | ------ | -------- | ---------------------------------------------------------------------------------------- |
| `page`    | string | query    | Opaque base64 keyset cursor for the next page (optional). See [Pagination](#pagination). |

**Response:** HTML page with email list

---

#### GET /feedbox

List emails in The Feed (newsletters, notifications).

| Parameter | Type   | Location | Description                                                                              |
| --------- | ------ | -------- | ---------------------------------------------------------------------------------------- |
| `page`    | string | query    | Opaque base64 keyset cursor for the next page (optional). See [Pagination](#pagination). |

**Response:** HTML page with email list

---

#### GET /paper_trail

List emails in Paper Trail (receipts, confirmations).

| Parameter | Type   | Location | Description                                                                              |
| --------- | ------ | -------- | ---------------------------------------------------------------------------------------- |
| `page`    | string | query    | Opaque base64 keyset cursor for the next page (optional). See [Pagination](#pagination). |

**Response:** HTML page with email list

---

#### GET /set_aside

List emails in the Set Aside stack.

**Response:** HTML page with email list

---

#### GET /reply_later

List emails in the Reply Later stack.

**Response:** HTML page with email list

---

#### GET /clearances

List emails waiting in the Screener.

**Response:** HTML page with screener entries

---

#### GET /topics/trash

List trashed emails.

**Response:** HTML page with trashed emails

---

#### GET /topics/spam

List spam emails.

**Response:** HTML page with spam emails

---

#### GET /entries/drafts

List draft emails.

**Response:** HTML page with drafts

---

### Search

#### GET /search

Search endpoint. Returns server-rendered search results.

| Parameter | Type   | Location | Description         |
| --------- | ------ | -------- | ------------------- |
| `q`       | string | query    | Search query string |

**Response:** HTML page with search results in a different structure from folder listings:

```html
<turbo-frame id="quick_search_results">
  <section class="search__results-group">
    <div class="action-group action-group--list">
      <div class="action-group__item">
        <a class="action-group__action--envelope" href="/topics/{topicId}#__entry_{entryId}">
          <span class="u-min-width">
            <span class="txt--ellipsis">{subject}</span>
            <small class="txt--subtle">{sender name}</small>
          </span>
          <time datetime="{ISO date}">{display time}</time>
        </a>
      </div>
    </div>
  </section>
</turbo-frame>
```

> **Important**: Search results use `a.action-group__action--envelope` elements, NOT `article.posting`. This requires a dedicated parser separate from the folder listing parser. Contact results use `a.action-group__action--contacts`.

---

#### GET /advanced_search

Full search page with filtering options (From, To, Subject, Date range, Label).

| Parameter | Type   | Location | Description         |
| --------- | ------ | -------- | ------------------- |
| `q`       | string | query    | Search query string |

**Response:** HTML page with:

- **Contacts** section: Matching email addresses
- **Messages** section: Matching email threads

> **Note**: Both `/search` and `/advanced_search` work. The MCP uses `/search` for simplicity; the web UI uses `/advanced_search` for the full results page.

---

### Sending Emails

#### POST /messages

Send a new email.

> **Important**: This endpoint requires browser form headers (`Sec-Fetch-Dest: document`, `Sec-Fetch-User: ?1`, `Origin`, `Referer`), not Ajax headers (`X-Requested-With: XMLHttpRequest`). Using Ajax headers returns 404.

**Content-Type:** `application/x-www-form-urlencoded`

| Field                          | Type   | Required | Description                              |
| ------------------------------ | ------ | -------- | ---------------------------------------- |
| `acting_sender_id`             | string | Yes      | Your Hey account ID                      |
| `acting_sender_email`          | string | Yes      | Your Hey email address                   |
| `entry[addressed][directly][]` | string | Yes      | Recipient email (repeat for multiple)    |
| `entry[addressed][copied][]`   | string | No       | CC recipient email (repeat for multiple) |
| `message[subject]`             | string | Yes      | Email subject                            |
| `message[content]`             | string | Yes      | Email body (HTML supported)              |

**Response:** 302 redirect to the new message (`/messages/{id}` or `/topics/{id}`)

---

### Draft Management

Verified live against Hey.com 2026-07-12 via Chrome network capture, including a raw authenticated `fetch()` from the page console to isolate the exact field contract.

#### POST /messages (create draft)

Creates a new draft in one request — the same endpoint as sending, but with `entry[status]=drafted` and no `commit` field.

**Content-Type:** `application/x-www-form-urlencoded`

| Field                          | Type   | Required | Description                                                                                                                                                                                  |
| ------------------------------ | ------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `acting_sender_id`             | string | Yes      | Your Hey account ID                                                                                                                                                                          |
| `entry[addressed][directly][]` | string | No       | Recipient email (repeat for multiple) — unlike sending, drafts may have zero recipients                                                                                                      |
| `entry[addressed][copied][]`   | string | No       | CC recipient email (repeat for multiple)                                                                                                                                                     |
| `message[subject]`             | string | No       | Draft subject                                                                                                                                                                                |
| `message[content]`             | string | No       | Draft body (HTML supported)                                                                                                                                                                  |
| `entry[status]`                | string | **Yes**  | Must be `drafted` — this is what distinguishes a draft-create from a send. Omitting `entry[status]` and including `commit=Send email` instead sends immediately (see `POST /messages` above) |

**Response:** `204 No Content` with a `Location: /messages/{draftId}` header containing the new draft's message ID. This is different from the send endpoint, which returns a `302` redirect.

> **Important**: `redirect: "manual"` fetch semantics do not intercept this — 204 is not a redirect status, so the `Location` header is readable directly from the response.

---

#### POST /messages/{draftId} (edit draft)

Updates an existing draft's fields. Same field contract as creation, plus the Rails method override.

**Headers:** Turbo Stream Accept header, same as reply Step 2.

```http
Accept: text/vnd.turbo-stream.html, text/html, application/xhtml+xml
X-CSRF-Token: [token]
Origin: https://app.hey.com
Referer: https://app.hey.com/imbox
```

| Field                          | Type   | Required | Description                                                |
| ------------------------------ | ------ | -------- | ---------------------------------------------------------- |
| `_method`                      | string | **Yes**  | Must be `patch` (Rails method override)                    |
| `acting_sender_id`             | string | Yes      | Your Hey account ID                                        |
| `entry[addressed][directly][]` | string | No       | Replaces the recipient list entirely (repeat for multiple) |
| `entry[addressed][copied][]`   | string | No       | Replaces the CC list entirely                              |
| `message[subject]`             | string | No       | Replaces the subject                                       |
| `message[content]`             | string | No       | Replaces the body                                          |
| `entry[status]`                | string | **Yes**  | Must be `drafted`                                          |

**Response:** `204 No Content`. This is the same URL pattern the UI uses for autosave (Hey's `autodraft` Stimulus controller fires this on every edit and on explicit "Save draft" clicks) — omitting `commit=Send email` keeps it a draft-only save.

---

#### POST /entries/drafts/{draftId} (delete draft)

Permanently deletes a draft. Confirmed via the trash icon's form in the live Drafts list (`GET /entries/drafts`) — this is a different URL shape from edit (`/entries/drafts/{id}`, not `/messages/{id}`).

**Content-Type:** `application/x-www-form-urlencoded`

| Field     | Type   | Required | Description                              |
| --------- | ------ | -------- | ---------------------------------------- |
| `_method` | string | **Yes**  | Must be `delete` (Rails method override) |

**Response:** Redirect/success on the Drafts page; does not move the draft to Trash — it is gone immediately, with no restore path in the UI.

---

#### Replying to Emails (Two-Step Flow)

Replying to an email in Hey.com is a **two-step process**: first create a draft, then send it via a PATCH request with Turbo Stream headers. A single POST to `/entries/{id}/replies` only creates a draft -- it does NOT send the reply.

##### Step 1: Create Draft

**`POST /entries/{entryId}/replies`**

Create a reply draft on a thread entry.

> **Important**: The reply endpoint uses the **entry ID** (not topic/thread ID). Fetch the thread page (`/topics/{threadId}`) and extract the entry ID from the reply form action (`/entries/{entryId}/replies`).

| Parameter | Type   | Location | Description                               |
| --------- | ------ | -------- | ----------------------------------------- |
| `id`      | string | path     | Entry ID (from reply form on thread page) |

**Headers:** Ajax-style headers (not browser form headers).

```http
X-Requested-With: XMLHttpRequest
X-CSRF-Token: [token]
```

**Content-Type:** `application/x-www-form-urlencoded`

| Field                   | Type   | Required | Description                  |
| ----------------------- | ------ | -------- | ---------------------------- |
| `acting_sender_id`      | string | Yes      | Your Hey account ID          |
| `message[content]`      | string | Yes      | Reply body (HTML supported)  |
| `message[auto_quoting]` | string | No       | `false` to skip auto-quoting |

**Response:** 302 redirect to `/topics/{threadId}?expanded_draft={draftId}`

Extract the `draftId` from the `expanded_draft` query parameter in the redirect Location header. This draft ID is the **message ID** needed for Step 2.

##### Step 2: Send Draft via PATCH

**`POST /messages/{draftId}` with `_method=patch`**

Send the previously created draft. This is the step that actually delivers the reply. Uses Rails method override (`_method=patch`) because `POST /messages/{id}` without it returns 404 (no create route exists for that path).

| Parameter | Type   | Location | Description                                           |
| --------- | ------ | -------- | ----------------------------------------------------- |
| `draftId` | string | path     | Draft message ID (from Step 1 `expanded_draft` param) |

**Headers:** Must include the Turbo Stream Accept header and standard origin headers.

```http
Accept: text/vnd.turbo-stream.html, text/html, application/xhtml+xml
X-CSRF-Token: [token]
Origin: https://app.hey.com
Referer: https://app.hey.com/topics/{threadId}
```

**Content-Type:** `application/x-www-form-urlencoded`

| Field                          | Type   | Required | Description                                                               |
| ------------------------------ | ------ | -------- | ------------------------------------------------------------------------- |
| `_method`                      | string | **Yes**  | Must be `patch` (Rails method override -- without this, returns 404)      |
| `acting_sender_id`             | string | Yes      | Your Hey account ID                                                       |
| `remember_last_sender`         | string | No       | `true` to persist sender choice                                           |
| `entry[addressed][directly][]` | string | Yes      | Recipient email(s) -- NOT pre-populated in draft                          |
| `message[subject]`             | string | Yes      | Reply subject (e.g. `Re: Original Subject`) -- NOT pre-populated in draft |
| `message[content]`             | string | Yes      | Reply body (HTML, e.g. `<div>Reply text</div>`)                           |
| `entry[scheduled_delivery]`    | string | No       | `false` for immediate send                                                |
| `entry[scheduled_bubble_up]`   | string | No       | `false` to skip bubble-up scheduling                                      |
| `commit`                       | string | **Yes**  | Must be `Send email` -- triggers actual delivery                          |

> **Important**: Recipients (`entry[addressed][directly][]`) and subject (`message[subject]`) are NOT pre-populated in the draft. You must include them in this request or the send will fail silently.

> **Discovery note**: The draft's send form lives inside a lazily-loaded Turbo Frame at `/topics/{threadId}/toolbar?expanded_draft={draftId}`, not on the main topic page. The `expanded_draft` entry ID IS the message ID for `/messages/{id}`.

**Response:** 200 with Turbo Stream HTML (confirms send)

---

### Organisation

#### PUT /entries/{id}/set_aside

Move an email to Set Aside.

| Parameter | Type   | Location | Description |
| --------- | ------ | -------- | ----------- |
| `id`      | string | path     | Entry ID    |

**Response:** 200 OK or redirect

---

#### DELETE /entries/{id}/set_aside

Remove an email from Set Aside.

| Parameter | Type   | Location | Description |
| --------- | ------ | -------- | ----------- |
| `id`      | string | path     | Entry ID    |

**Response:** 200 OK or redirect

---

#### PUT /entries/{id}/reply_later

Move an email to Reply Later.

| Parameter | Type   | Location | Description |
| --------- | ------ | -------- | ----------- |
| `id`      | string | path     | Entry ID    |

**Response:** 200 OK or redirect

---

#### ~~DELETE /entries/{id}/reply_later~~ (DEPRECATED)

> **Warning**: This endpoint does NOT work for removing emails from Reply Later. Use `POST /postings/moves` instead.

---

#### POST /postings/moves

Move postings between boxes (used for "Done" action in Reply Later and Set Aside).

| Parameter | Type   | Location | Description                           |
| --------- | ------ | -------- | ------------------------------------- |
| `box_id`  | string | query    | Destination box ID (see values below) |

**Content-Type:** `application/x-www-form-urlencoded`

| Field         | Type   | Required | Description                         |
| ------------- | ------ | -------- | ----------------------------------- |
| `posting_ids` | string | Yes      | Comma-separated posting IDs to move |

**Box ID Values:**

| Value     | Description                                        |
| --------- | -------------------------------------------------- |
| `2145533` | Imbox/Done (removes from Reply Later or Set Aside) |

> **Note**: The `box_id` value may vary per account. Capture from the form action in the Hey.com UI.

**Example:** `POST /postings/moves?box_id=2145533` with form data `posting_ids=1119492279`

**Response:** 200 OK or redirect

---

#### PUT /entries/{id}/read

Mark an email as read.

| Parameter | Type   | Location | Description |
| --------- | ------ | -------- | ----------- |
| `id`      | string | path     | Entry ID    |

**Response:** 200 OK or redirect

---

#### DELETE /entries/{id}/read

Mark an email as unread.

| Parameter | Type   | Location | Description |
| --------- | ------ | -------- | ----------- |
| `id`      | string | path     | Entry ID    |

**Response:** 200 OK or redirect

---

#### POST /clearances/{id}

Screen in (approve) or screen out (reject) a sender. When approving, optionally direct future emails to a non-default destination (Feed or Paper Trail).

| Parameter | Type   | Location | Description                            |
| --------- | ------ | -------- | -------------------------------------- |
| `id`      | string | path     | Clearance ID (from screener page HTML) |

**Content-Type:** `application/x-www-form-urlencoded`

| Field                 | Type   | Required | Description                                                                                                                                                                                        |
| --------------------- | ------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `_method`             | string | Yes      | `patch`                                                                                                                                                                                            |
| `status`              | string | Yes      | `approved` (screen in) or `denied` (screen out)                                                                                                                                                    |
| `designation_box_id`  | string | No       | Account-specific box ID. When omitted with `status=approved`, future emails land in Imbox (default). Set to the Feed or Paper Trail `box_id` to route there instead. Ignored when `status=denied`. |
| `mark_topics_as_seen` | string | No       | Set to `true` alongside `status=approved` to also clear any "New for you" dots from the new sender's existing threads. Used by the UI's "Screen in & Mark Seen" affordance.                        |
| `reply_to_topic_id`   | string | No       | Topic ID. When set alongside `status=approved`, the UI opens the reply composer for that thread after approving.                                                                                   |

> **Box IDs are account-specific** and must be discovered at runtime by reading the bulk-action forms on `/imbox` and matching `data-bulk-actions-target` (e.g. `feedboxButton`, `trailboxButton`) to the `box_id` query string in the form action. Same mechanism already used for `hey_move_to`.

**Response:** 200 OK or redirect

---

#### POST /contacts/{contactId}/clearance

Change the clearance status of a contact who already exists in your Hey account. Used by the contact page (`/contacts/{id}`) to toggle between "Screened Out" (block future emails without flagging existing ones as spam), "Imbox", "The Feed", and "Paper Trail" destinations.

This is the surface for blocking an **already-approved** sender. For senders pending in the Screener (no contact yet), use `POST /clearances/{clearanceId}` instead.

| Parameter   | Type   | Location | Description                                                                                                       |
| ----------- | ------ | -------- | ----------------------------------------------------------------------------------------------------------------- |
| `contactId` | string | path     | Contact ID (`/contacts/{id}`, surfaced as `a[href]` on search results, thread sender names, and screener entries) |
| `status`    | string | query    | `denied` (screen out) or `approved` (re-approve a previously screened-out contact)                                |

**Content-Type:** `application/x-www-form-urlencoded`

| Field     | Type   | Required | Description                                          |
| --------- | ------ | -------- | ---------------------------------------------------- |
| `_method` | string | Yes      | `put` (Rails method override; bare POST returns 404) |

**Response:** 200 OK or redirect

> **Resolving an email to a contactId**: `GET /search?q={email}` includes a contacts row with `a.action-group__action--contacts[href="/contacts/{id}"]` (per the search section above). The MCP's `findContactIdByEmail` reuses this parser.

> **Destination toggle**: The contact page also exposes sibling forms for "Imbox", "The Feed", and "Paper Trail" delivery destinations. These post a `contact_id` field to `POST /boxes/{boxId}/designations` (below). Reading the current destination uses `GET /contacts/{contactId}/box_settings`.

---

#### GET /contacts/{contactId}/box_settings

The contact page's "Change delivery settings" menu, loaded into `<turbo-frame id="contact_box_settings">`. It shows where Hey delivers this sender's mail.

| Parameter   | Type   | Location | Description                             |
| ----------- | ------ | -------- | --------------------------------------- |
| `contactId` | string | path     | Contact ID (see `findContactIdByEmail`) |

**Response:** HTML. Under the heading "Deliver their emails to…", one button per destination with `role="menuitemradio"` and `data-bridge-group="deliver"`. The current destination has `aria-checked="true"` and `data-bridge-selected="true"`, and its wrapper has `action-group__item--selected`:

| Button class                         | Destination  |
| ------------------------------------ | ------------ |
| `action-group__action--imbox`        | Imbox        |
| `action-group__action--feedbox`      | The Feed     |
| `action-group__action--trailbox`     | Paper Trail  |
| `action-group__action--screened-out` | Screened Out |

A second group, `data-bridge-group="display"`, holds "Separately" and bundled display options and is not part of the destination.

> Structure taken from a captured contact page (2026-10). Read by `src/contact-box.ts` for `sender_group` on tool output (`src/sender-groups.ts`). Answers are cached in `contact_boxes`: a setting for 30 days, "none" (not a contact, or nothing selected) for one day.

---

#### POST /boxes/{boxId}/designations

Route a contact's future mail to a box. Posted by the non-selected destination buttons in the box settings menu.

| Parameter | Type   | Location | Description                                                            |
| --------- | ------ | -------- | ---------------------------------------------------------------------- |
| `boxId`   | string | path     | Account-specific box ID (Feed or Paper Trail), as in `/postings/moves` |

**Content-Type:** `application/x-www-form-urlencoded`

| Field        | Type   | Required | Description |
| ------------ | ------ | -------- | ----------- |
| `contact_id` | string | Yes      | Contact ID  |

> Documented from the captured form. Not used by the MCP.

---

#### POST /postings/moves

Move emails between Hey.com boxes (Imbox, Feed, Paper Trail, Set Aside, Reply Later). This is the general-purpose box move endpoint used by Hey's web UI for all inter-box moves.

| Parameter | Type   | Location | Description                                                |
| --------- | ------ | -------- | ---------------------------------------------------------- |
| `box_id`  | string | query    | Target box ID (account-specific, extracted from page HTML) |

**Content-Type:** `application/x-www-form-urlencoded`

| Field         | Type   | Required | Description                                          |
| ------------- | ------ | -------- | ---------------------------------------------------- |
| `posting_ids` | string | Yes      | Posting ID(s) to move (comma-separated for multiple) |

**Box targets** (identified by `data-bulk-actions-target` attribute on the form element):

| Target       | Attribute                     | Description         |
| ------------ | ----------------------------- | ------------------- |
| Imbox / Done | `doneButton` or `imboxButton` | Move to Imbox       |
| Feed         | `feedboxButton`               | Move to The Feed    |
| Set Aside    | `asideboxButton`              | Move to Set Aside   |
| Reply Later  | `laterboxButton`              | Move to Reply Later |
| Paper Trail  | `trailboxButton`              | Move to Paper Trail |

> **Note**: The `box_id` is account-specific and cannot be hardcoded. Extract it from page HTML by finding forms with `action` containing `/postings/moves` and matching the `data-bulk-actions-target` attribute.

**Example** (move to Paper Trail):

```
POST /postings/moves?box_id=2145537
Content-Type: application/x-www-form-urlencoded

posting_ids=1180230233
```

**Response:** 200 OK or redirect

---

#### POST /topics/{topicId}/bubble_up

Schedule a single topic to bubble back up to Imbox. This is the canonical endpoint — verified against the live Hey UI (every slot button on the bubble-up menu posts here).

| Parameter    | Type    | Location | Description                                                                                           |
| ------------ | ------- | -------- | ----------------------------------------------------------------------------------------------------- |
| `topicId`    | string  | path     | **Topic ID** (NOT posting ID — they are different numbers and posting IDs return 404)                 |
| `slot`       | string  | query    | When to bubble up (see values below). Omit for `now` — use `/topics/{topicId}/bubble_up_now` instead. |
| `waiting_on` | boolean | query    | If `true`, makes bubble-up conditional on no reply (use with `slot=custom`)                           |

**POST Body (for `custom` slot):**

| Field  | Type   | Required         | Description               |
| ------ | ------ | ---------------- | ------------------------- |
| `date` | string | Yes (for custom) | Date in YYYY-MM-DD format |

**Slot Values:**

| Value         | Description                                  | Endpoint                                                       |
| ------------- | -------------------------------------------- | -------------------------------------------------------------- |
| `now`         | Immediately                                  | `POST /topics/{topicId}/bubble_up_now` (no `slot` query param) |
| `today`       | Later today (typically 18:00)                | `POST /topics/{topicId}/bubble_up?slot=today`                  |
| `tomorrow`    | Tomorrow morning (typically 08:00)           | `POST /topics/{topicId}/bubble_up?slot=tomorrow`               |
| `weekend`     | This weekend (typically Saturday 08:00)      | `POST /topics/{topicId}/bubble_up?slot=weekend`                |
| `next_week`   | Next week (typically Monday 08:00)           | `POST /topics/{topicId}/bubble_up?slot=next_week`              |
| `surprise_me` | Random time chosen by Hey                    | `POST /topics/{topicId}/bubble_up?slot=surprise_me`            |
| `custom`      | Specific date (requires `date` in POST body) | `POST /topics/{topicId}/bubble_up?slot=custom`                 |

**Examples:**

Standard bubble-up:

```
POST /topics/1998225494/bubble_up?slot=tomorrow
```

Custom date:

```
POST /topics/1998225494/bubble_up?slot=custom
Content-Type: application/x-www-form-urlencoded

date=2026-01-28
```

Conditional bubble-up (if no reply by date):

```
POST /topics/1998225494/bubble_up?slot=custom&waiting_on=true
Content-Type: application/x-www-form-urlencoded

date=2026-01-28
```

To pop/dismiss a bubble:

```
DELETE /topics/1998225494/bubble_up
```

**Response:** 200 OK or 302 redirect.

> **Note**: An older `/postings/bubble_up?posting_ids[]={id}` endpoint exists for bulk operations but was removed as a fallback in the MCP server (2026-05-11): it accepts posting IDs rather than topic IDs and was masking 404 errors that signal callers passed the wrong ID type. The MCP server now uses `/topics/{topicId}/bubble_up*` exclusively for `hey_bubble_up`, `hey_bubble_up_if_no_reply`, and `hey_pop_bubble`.

---

#### POST /postings/{id}/muting

Ignore/mute a thread (stop receiving notifications).

| Parameter | Type   | Location | Description |
| --------- | ------ | -------- | ----------- |
| `id`      | string | path     | Posting ID  |

**Response:** 200 OK or redirect

---

#### DELETE /postings/{id}/muting

Un-ignore/unmute a thread.

| Parameter | Type   | Location | Description |
| --------- | ------ | -------- | ----------- |
| `id`      | string | path     | Posting ID  |

**Response:** 200 OK or redirect

---

### Thread Status

> **Breaking change (2026-05)**: Status endpoints moved from topic-based to entry-based. `POST /topics/{id}/status/*` now returns 404. Hey's UI fires the forms below; the MCP resolves a `topicId` to one of its `entryId`s by reading the thread page (`/topics/{id}`) and grepping the first `/entries/(\d+)/status/` form action.

#### POST /entries/{entryId}/status/trashed

Move a thread to Trash. Applied to any single entry within the thread; Hey propagates the status to the whole thread server-side.

| Parameter | Type   | Location | Description                               |
| --------- | ------ | -------- | ----------------------------------------- |
| `entryId` | string | path     | Entry ID (any entry from the thread page) |

**Content-Type:** `application/x-www-form-urlencoded`

| Field     | Type   | Required | Description |
| --------- | ------ | -------- | ----------- |
| `_method` | string | Yes      | `put`       |

**Response:** 200 OK or redirect

---

#### POST /entries/{entryId}/status/active

Restore a thread from Trash. Same body shape as `trashed`.

---

#### POST /entries/{entryId}/status/spam

Mark a thread as Spam (and block sender for future). Same body shape as `trashed`.

---

#### POST /entries/{entryId}/status/ham

Mark a thread as Not Spam (restore from spam). Same body shape as `trashed`.

---

#### POST /postings/trash

Trash one or more Paper Trail bundle items (postings with no thread). This is the only "destructive" action Hey's bundle UI exposes — spam/block is **not available** for bundles. The MCP falls back to this endpoint automatically when `hey_set_status(action=trash)` is called on a bundle ID.

**Content-Type:** `application/x-www-form-urlencoded`

| Field         | Type   | Required | Description                 |
| ------------- | ------ | -------- | --------------------------- |
| `posting_ids` | string | Yes      | Comma-separated posting IDs |

**Response:** 200 OK or redirect

---

#### POST /topics/{id}/unseen

Mark a thread as unseen/unread.

| Parameter | Type   | Location | Description     |
| --------- | ------ | -------- | --------------- |
| `id`      | string | path     | Topic/Thread ID |

**Response:** 200 OK or redirect

---

### New for You ("Seen" / Observation)

Hey shows newly-arrived emails at the top of the Imbox in a "New for you" tray, each with an orange unseen dot. Clicking an item in the UI fires `POST /postings/seen` for that posting; the "Mark all as seen" button fires `POST /boxes/{boxId}/observation` (loaded into a hidden Turbo Frame at `GET /boxes/{boxId}/observation/new`).

This "seen" state is distinct from per-entry "read" state (`PUT/DELETE /entries/{id}/read`) and from the thread-level "unseen" toggle (`POST /topics/{id}/unseen`). Reading or organising a thread does **not** automatically clear the tray dot; only these two endpoints do.

#### POST /postings/seen

Clear the "New for you" dot for one or more postings.

**Content-Type:** `application/x-www-form-urlencoded`

| Field         | Type   | Required | Description                              |
| ------------- | ------ | -------- | ---------------------------------------- |
| `posting_ids` | string | Yes      | Posting ID(s), comma-separated for batch |

**Response:** 200 OK or redirect

---

#### POST /boxes/{boxId}/observation

Acknowledge every currently-new item in a box at once — equivalent to clicking "Mark all as seen" at the top of the Imbox's "New for you" tray. Creates a single Observation record; no per-posting body required.

| Parameter | Type   | Location | Description                                                                                                        |
| --------- | ------ | -------- | ------------------------------------------------------------------------------------------------------------------ |
| `boxId`   | string | path     | Account-specific Imbox box ID (extract from `/imbox` page's `data-bulk-actions-target="imboxButton"` form action). |

**Body:** none (just the CSRF header via `X-CSRF-Token`).

**Response:** 200 OK or redirect

> The UI uses a hidden Turbo Frame trick: `<form action="/boxes/{boxId}/observation/new" method="get">` loads a fragment into a hidden `<turbo-frame id="new_observation" target="_top">`, which then auto-submits as the POST above. Calling the POST directly skips the GET.

---

### Labels

#### GET /folders

List all labels/folders.

**Response:** HTML page with all labels and their folder IDs

---

#### GET /folders/{id}

View emails with a specific label.

| Parameter | Type   | Location | Description     |
| --------- | ------ | -------- | --------------- |
| `id`      | string | path     | Folder/Label ID |

**Response:** HTML page with labelled emails

---

#### GET /my/navigation

Get the navigation menu (includes all folders/labels).

**Response:** HTML fragment with navigation structure

---

#### POST /topics/{id}/filings

Add a label to a thread.

| Parameter   | Type   | Location | Description              |
| ----------- | ------ | -------- | ------------------------ |
| `id`        | string | path     | Topic/Thread ID          |
| `folder_id` | string | query    | Label/folder ID to apply |

**Response:** 200 OK or redirect

---

#### DELETE /topics/{id}/filings

Remove a label from a thread.

| Parameter   | Type   | Location | Description               |
| ----------- | ------ | -------- | ------------------------- |
| `id`        | string | path     | Topic/Thread ID           |
| `folder_id` | string | query    | Label/folder ID to remove |

**Response:** 200 OK or redirect

---

### Collections

#### GET /collections

List all collections.

**Response:** HTML page with collection list

---

#### GET /collections/{id}

View emails in a specific collection.

| Parameter | Type   | Location | Description   |
| --------- | ------ | -------- | ------------- |
| `id`      | string | path     | Collection ID |

**Response:** HTML page with collection emails

---

#### POST /topics/{id}/collecting

Add a thread to a collection.

| Parameter       | Type   | Location | Description             |
| --------------- | ------ | -------- | ----------------------- |
| `id`            | string | path     | Topic/Thread ID         |
| `collection_id` | string | query    | Collection ID to add to |

**Response:** 200 OK or redirect

---

#### DELETE /topics/{id}/collecting

Remove a thread from a collection.

| Parameter       | Type   | Location | Description                  |
| --------------- | ------ | -------- | ---------------------------- |
| `id`            | string | path     | Topic/Thread ID              |
| `collection_id` | string | query    | Collection ID to remove from |

**Response:** 200 OK or redirect

---

## HTML Response Structure

Hey.com uses Hotwire/Turbo for dynamic updates. Email lists are typically contained in:

### Compose Page (`/messages/new`)

The compose page contains the sender selection dropdown, used to determine the user's account ID and email:

```html
<select name="acting_sender_id" id="acting_sender_id">
  <option value="12345678" selected>user@example.com</option>
  <option value="87654321">other@example.com</option>
</select>
```

To extract account info:

- **Sender ID**: Get `value` attribute from the selected `<option>`
- **Sender Email**: Get text content from the selected `<option>`
- **All self-aliases**: Iterate every `<option>` in the select. Each option text is one of the account's sender aliases. Reply-recipient resolution (`hey_reply`) must treat all of them as "self" — otherwise a thread whose latest prior message came from a secondary alias is mistaken for an external sender and the reply loops back to the user.

> **Note**: Previous versions of Hey.com used separate `<input>` elements for `acting_sender_id` and `acting_sender_email`. The current structure uses a `<select>` dropdown where the email is in the option text.

- `turbo-frame` elements with IDs like `entry_{id}` or `posting_{id}`
- Elements with `data-entry-id` or `data-posting-id` attributes
- CSS classes like `.posting`, `.entry`, `.sender`, `.subject`

### Email Entry Structure

Standard list views (Imbox, Feed, Paper Trail, Set Aside) use `article.posting`:

```html
<article class="bulk-actions__container posting" data-identifier="12345" id="posting_12345">
  <div class="posting__body">
    <img class="avatar" alt="John Doe <john@example.com>">
    <a href="/topics/67890" class="posting__link">
      <span class="posting__title">Hello World</span>
      <span class="posting__detail">John Doe</span>
      <span class="posting__summary">Preview of email content...</span>
    </a>
    <time class="posting__time" datetime="2024-01-15T10:30:00Z">Jan 15</time>
  </div>
</article>
```

### View-Specific Differences

| View                                 | CSS Classes                                              | Notes                                                                                             |
| ------------------------------------ | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `/imbox`, `/feedbox`, `/paper_trail` | `article.posting`                                        | Standard list view                                                                                |
| `/set_aside`                         | `article.bulk-actions__container.posting`                | Has both classes                                                                                  |
| `/reply_later`                       | `article.bulk-actions__container`                        | "Focus & Reply" view - **missing** `.posting` class                                               |
| `/entries/drafts`                    | `article.posting` (no `data-identifier`/`data-entry-id`) | No `/topics/` link either — the only ID-bearing link is `/messages/{id}/edit`. See ID Types below |
| Imbox parking tray                   | `presentation` elements                                  | Shows Reply Later + Set Aside at bottom of imbox                                                  |

### Parsing Emails

To reliably extract emails from all views, use this selector:

```css
article.posting, article.bulk-actions__container[data-identifier]
```

Key data attributes:

- `data-identifier` - Posting ID (most reliable ID)
- `data-list-name` - View type (`asidebox`, `laterbox`, etc.)
- `data-box-kind` - Box type identifier

### ID Types

| ID Type      | Source                          | Used For                                                                                                                                                                                        |
| ------------ | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `postingId`  | `data-identifier` attribute     | `/postings/{id}/*` operations                                                                                                                                                                   |
| `topicId`    | Link href `/topics/{id}`        | `/topics/{id}/*` operations (trash, labels, etc.)                                                                                                                                               |
| `entryId`    | URL fragment `#__entry_{id}`    | `/entries/{id}/*` operations (set_aside, reply_later)                                                                                                                                           |
| (draft) `id` | Link href `/messages/{id}/edit` | `/messages/{id}` (edit/send) and `/entries/drafts/{id}` (delete) — used only as a last-resort fallback when no topic/entry/posting ID is present, which is always the case on `/entries/drafts` |

---

## Session Management

When a session expires, requests return a 302 redirect to `/sign_in`. The mcp-hey client detects this and triggers re-authentication.

---

## Known Issues

1. **Turbo Streams**: Some endpoints use Turbo Streams for partial updates, which may require special handling
2. **File attachments**: Upload flow not yet implemented
3. **Bulk operations**: Some bulk operations may use different endpoint patterns
4. **Header requirements vary by endpoint**: Send (`POST /messages`) requires browser form headers (`Sec-Fetch-Dest: document`, `Sec-Fetch-User: ?1`, `Origin`, `Referer`); Ajax headers cause 404. Reply Step 1 (`POST /entries/{id}/replies`) uses Ajax headers. Reply Step 2 (`POST /messages/{draftId}`) requires Turbo Stream Accept header plus `Origin` and `Referer`.
5. **Reply Step 2 requires `_method=patch`**: `POST /messages/{id}` without `_method=patch` in the form body returns 404. This is a Rails method override -- the actual route is `PATCH /messages/{id}`.
6. **Reply draft fields not pre-populated**: The draft created in Step 1 does not pre-populate recipients or subject. Both `entry[addressed][directly][]` and `message[subject]` must be explicitly included in the Step 2 PATCH request.
7. **`commit=Send email` required for reply delivery**: Without `commit=Send email` in the Step 2 form body, the draft is updated but not sent.

---

## Changelog

| Date       | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 2025-12    | Cookie name changed from `_hey_session` to `session_token`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 2025-01    | Documented correct bubble up endpoint as `/postings/bubble_up?posting_ids[]={id}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 2025-01    | Documented compose page URL as `/messages/new`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 2026-01    | Documented Reply Later "Focus & Reply" view uses different CSS class (`bulk-actions__container` only, no `posting` class)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 2026-01    | Added view-specific HTML differences table and parsing guidance                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 2026-01    | Compose page sender selection changed from `<input>` elements to `<select>` dropdown; email now in option text content                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 2026-01    | **BREAKING**: Reply Later "Done" action uses `POST /postings/moves?box_id={boxId}` with `posting_ids` form field, NOT `DELETE /entries/{id}/reply_later`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 2026-01    | Added Paper Trail bundles endpoint: `GET /postings/{id}/bundles/unseen` for grouped transactional emails                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 2026-01    | Added new bubble-up slot values: `surprise_me` (random time), `custom` (specific date with `date` POST body)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 2026-01    | Added `waiting_on=true` query parameter for conditional bubble-up (only bubble up if no reply by date)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 2026-03    | **BREAKING**: Send endpoint changed from `POST /entries` to `POST /messages` (former returns 404)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 2026-03    | Send and reply endpoints require browser form headers, not Ajax headers (causes silent failures)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 2026-03    | **BREAKING**: Reply is a two-step flow: (1) `POST /entries/{id}/replies` creates a draft (302 with `expanded_draft={draftId}`), (2) `POST /messages/{draftId}` with `_method=patch`, Turbo Stream Accept header, `commit=Send email`, recipients, and subject sends the draft. Step 1 alone only creates a draft                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 2026-03    | Reply Step 2 requires `_method=patch` (Rails method override) -- without it, `POST /messages/{id}` returns 404                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 2026-03    | Reply draft does not pre-populate recipients or subject -- both must be included in Step 2 PATCH                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 2026-03    | Draft send form discovered at `/topics/{threadId}/toolbar?expanded_draft={draftId}` (lazy-loaded Turbo Frame), not on main topic page                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 2026-04    | Documented that `GET /messages/{id}.text` returns multipart MIME including base64 attachments and `text/calendar` parts; surfaced via new `hey_download_attachment` and `hey_get_calendar_invite` tools                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 2026-05    | **BREAKING**: Move to Paper Trail uses `POST /topics/{id}/moves?box_id={ptBoxId}` (thread view) or `POST /postings/moves?box_id={ptBoxId}` with `posting_ids` (list view), NOT `POST /topics/{id}/status/paper_trail` (which never existed). `box_id` is account-specific                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 2026-05    | Documented `POST /postings/moves` and `POST /topics/{id}/moves` as the box-move endpoints for inter-box moves (Imbox, Feed, Paper Trail, Set Aside, Reply Later)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 2026-05    | **BREAKING**: Status endpoints (`/topics/{id}/status/trashed`, `active`, `spam`, `ham`) now require `_method=put` form field (Rails PUT override). Bare POST returns 404                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 2026-05    | **BREAKING**: Set Aside and Reply Later now use `POST /topics/{id}/moves?box_id={boxId}` instead of `PUT /entries/{id}/set_aside` and `PUT /entries/{id}/reply_later`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 2026-05    | **BREAKING**: Label removal uses `POST /topics/{id}/filings/{filingId}` with `_method=delete`. Filing ID obtained from `/topics/{id}/filings` (Turbo Frame). Old `DELETE /topics/{id}/filings?folder_id={labelId}` returns 404                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 2026-05    | Documented Hey.com entity model: Posting (list item), Topic (thread), Entry (single message) use different endpoint patterns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 2026-05    | `/messages/{id}.text` requires entry/message ID, not topic ID. Added `resolveMessageId` to resolve topic IDs to message IDs via the topic page HTML                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 2026-05    | Documented `POST /clearances/{id}` optional `designation_box_id` field — routes approved senders' future emails into Feed or Paper Trail (omit for Imbox default). Also captured `mark_topics_as_seen` and `reply_to_topic_id` variants (not yet surfaced via MCP).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 2026-05    | **BREAKING**: Status endpoints moved from `POST /topics/{id}/status/*` to `POST /entries/{entryId}/status/*` with `_method=put`. The topic-based paths now return 404. MCP `setTopicStatus` resolves the topic to one of its entries by reading `/topics/{id}` and grepping `/entries/(\d+)/status/` from the form actions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 2026-05-11 | Fix: `hey_reply` recipient resolution now treats every entry in the `acting_sender_id` dropdown as a self-alias, preventing replies from looping back to a user's secondary address when the latest prior thread message was sent from that alias.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 2026-05    | Documented `POST /postings/trash` with `posting_ids` for trashing Paper Trail bundle items (the only destructive action bundles expose; spam/block is unavailable). MCP `hey_set_status(action=trash)` falls back to this when no entry can be resolved.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 2026-05    | Documented "New for you" tray endpoints: `POST /postings/seen` with `posting_ids` (per-posting) and `POST /boxes/{boxId}/observation` (bulk for an entire box). Surfaced via new `hey_mark_seen` MCP tool (optional `posting_id` switches per-posting vs bulk). Distinct from per-entry read state and from the existing `POST /topics/{id}/unseen` toggle.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 2026-05    | Documented `POST /contacts/{contactId}/clearance?status={approved\|denied}` with `_method=put` — the contact-page surface for blocking an already-approved sender without flagging emails as spam. MCP `hey_screen(action=reject)` now falls back to this endpoint via `findContactIdByEmail` when the sender is not pending in the screener.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 2026-05-11 | **BREAKING (MCP)**: Bubble-up MCP tools (`hey_bubble_up`, `hey_bubble_up_if_no_reply`, `hey_pop_bubble`) renamed their `posting_id` parameter to `topic_id`. Empirically verified against the live Hey UI: every bubble-up form on `/topics/{id}/bubble_up/menu` posts to `/topics/{topicId}/bubble_up*` — passing a posting ID yields 404. Removed the `/postings/bubble_up?posting_ids[]=` fallback (it accepted a different ID type and masked the 404 signal).                                                                                                                                                                                                                                                                                                                                                                                     |
| 2026-07-12 | Added draft management: `POST /messages` with `entry[status]=drafted` (no `commit`) creates a draft and returns its ID via the `Location` header on a `204`; `POST /messages/{id}` with `_method=patch` and `entry[status]=drafted` edits it; `POST /entries/drafts/{id}` with `_method=delete` removes it permanently (no trash/restore). Verified live via Chrome network capture and a raw authenticated `fetch()`. Surfaced via new `hey_save_draft`, `hey_edit_draft`, `hey_delete_draft` MCP tools.                                                                                                                                                                                                                                                                                                                                              |
| 2026-07-12 | **Fix**: `hey_list_emails(folder="drafts")` was silently returning zero results — `extractEmailsFromHtml` only recognised `/topics/{id}` links for ID extraction, but draft rows carry no `data-identifier`/`data-entry-id` and no `/topics/` link, only `/messages/{id}/edit`. Added a message-ID fallback so drafts are no longer dropped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 2026-09-21 | Added `hey_list_emails(folder="sent")` reading `GET /sent` (confirmed as the send-success redirect target by the existing `classifyRedirect` check in `src/tools/send.ts`). Reuses the same `article.posting` row parser as every other folder. `from` is hardcoded to `"Me"` (always true for a sent item); the name/email the row markup actually surfaces is treated as the recipient and returned under `to`/`toEmail` instead, except when it's the literal placeholder `"Me"` (as seen on Drafts rows), in which case `to` is left unset rather than mislabelling a placeholder as a recipient. **Unverified live**: no Sent-page HTML was available to confirm the `.posting__detail` value is actually the recipient rather than another "Me" placeholder — treat `to`/`toEmail` accuracy as unconfirmed until checked against a real mailbox. |
| 2026-10    | Documented `GET /contacts/{contactId}/box_settings` (current delivery destination, marked `aria-checked="true"` in the `deliver` group) and `POST /boxes/{boxId}/designations` (change it). The first backs `sender_group` on message results; lookups pair it with `GET /search?q={email}`, are budgeted per tool call and run at most 3 at a time.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
