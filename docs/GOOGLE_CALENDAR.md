# Google Calendar: one-time setup (owner)

Hi's planner can connect to each person's Google Calendar:

- **Their Google events show in the Hi planner.** Only on their own phone.
- **Their Hi plans are copied** into a calendar called **"Hi"** in their Google account. Edits made there come back to Hi.
- **Find a time** can use both people's busy times. Only the times are shared, never what the events are.

It's optional, per person, and switched on from **Planner → ⚙︎ → Google Calendar → Connect**.

The app can be deployed before you do these steps; nothing breaks. Until the steps are done, tapping **Connect** says
"Google Calendar isn't set up on the server yet."

Everything is in the Google Cloud console for project **hi-dropchat**. Sign in with the account that owns the
Firebase project.

## 1. Turn on the Google Calendar API

1. Open <https://console.cloud.google.com/apis/library/calendar-json.googleapis.com?project=hi-dropchat>.
2. Press **Enable**.

## 2. Add the calendar permissions to the sign-in screen

1. Open **Google Auth Platform → Data access**: <https://console.cloud.google.com/auth/scopes?project=hi-dropchat>.
2. Press **Add or remove scopes**.
3. Paste these four lines into **Manually add scopes**, then press **Add to table** and **Update**:

   ```
   https://www.googleapis.com/auth/calendar.app.created
   https://www.googleapis.com/auth/calendar.calendarlist.readonly
   https://www.googleapis.com/auth/calendar.events.readonly
   https://www.googleapis.com/auth/calendar.freebusy
   ```

4. Press **Save**.

These scopes are deliberately narrow:

- Hi can create and change only its own "Hi" calendar.
- It can read the person's other events and list their calendars.
- It can check when they're busy.
- It can't edit or delete anything else.

## 3. Publish the app (no Google review needed for now)

Open **Google Auth Platform → Audience**: <https://console.cloud.google.com/auth/audience?project=hi-dropchat>.

- If **Publishing status** says **Testing**, press **Publish app** and confirm.
  - **Why:** in Testing mode Google cuts the connection after **7 days**, and only listed test users can connect.
- Once it's **In production** but not yet verified by Google:
  - People see a **"Google hasn't verified this app"** screen when they connect. They tap **Advanced**, then
    **Go to hi-dropchat.web.app**, then allow access. Hi's settings explain this.
  - Up to **100 people** can connect.
  - If Hi grows past that, apply for verification on the same page. It's free, takes a few weeks, and needs a privacy
    policy page.

## 4. Let Google send people back to Hi

1. Open **Google Auth Platform → Clients**: <https://console.cloud.google.com/auth/clients?project=hi-dropchat>.
2. Open **Web client (auto created by Google Service)**. Its ID starts `760909245589-57rgu02i…`; it's the same client
   Google sign-in uses.
3. Under **Authorized redirect URIs**, press **Add URI** and enter exactly:

   ```
   https://hi-dropchat.web.app/gcal/callback
   ```

   Keep the existing `https://hi-dropchat.web.app/__/auth/handler`.
4. Press **Save**.
5. On the same page, under **Client secrets**, copy the secret (it starts with `GOCSPX-`). You need it in step 5.
   - **Never** paste it into the chat, the code or GitHub.

## 5. Store the client secret where only the server can read it

1. Open **Secret Manager**: <https://console.cloud.google.com/security/secret-manager?project=hi-dropchat>.
2. If asked, press **Enable** to turn on the Secret Manager API.
3. Press **Create secret**:
   - **Name:** `GOOGLE_OAUTH_CLIENT_SECRET`
   - **Secret value:** paste the secret from step 4.
   - Press **Create secret**.
4. Still on that secret, open the **Permissions** tab and press **Grant access**:
   - **New principals:** `760909245589-compute@developer.gserviceaccount.com` (the identity Hi's Cloud Functions run as).
   - **Role:** **Secret Manager Secret Accessor**.
   - Press **Save**.

That's it. The functions read the secret the first time someone connects, so there's no redeploy and no CI change.

## Check it works

1. Open Hi, then **Planner → ⚙︎ → Google Calendar → Connect Google Calendar**.
2. Choose your Google account, go through the "unverified" screen, and allow access.
3. You should land back on the planner settings with **✓ Connected**.
4. In Google Calendar, a new calendar called **Hi** appears with your upcoming plans.

If connecting fails, the logs are in Firebase console → **Functions → Logs**. Look for `gcal`.

| Message | Fix |
| --- | --- |
| `secret_missing` / "isn't set up on the server yet" | Step 5 isn't done, or the permission is missing. |
| `redirect_uri_mismatch` (on Google's page) | Step 4: check the URI exactly. |
| `access_denied` / "This app is blocked" | Step 2 or step 3. |

## How it works

| Piece | What it does |
| --- | --- |
| `gcalStart` | Makes a one-time sign-in link to Google, valid for 10 minutes. |
| `/gcal/callback` → `gcalCallback` | Swaps Google's code for tokens. Makes the "Hi" calendar and copies upcoming plans into it. |
| `gcalPersonalPlan`, `gcalSharedPlan` | Firestore triggers: when a plan changes, update it in each connected person's Hi calendar. Voting plans and "Can't" are left out. |
| `/gcal/hook` → `gcalWebhook` | Google says the Hi calendar changed; Hi pulls the changes. |
| `plannerSummary` (every 15 minutes) | Pulls changes too, in case a webhook was missed, and renews Google's webhook before it runs out. |
| `gcalEvents`, `gcalBusy`, `gcalCalendars` | What the planner shows; Find a time; the calendar picker. |
| `gcalDisconnect` | Revokes access, forgets the tokens and can delete the Hi calendar. Deleting the Hi account does the same. |

**Where things are stored:**

- Tokens live in `gcalUsers/{uid}`, which no phone can read or write; only the functions can.
- The person's choices live in `users/{uid}/gcal/state`. They can change which calendars show, copying, and sharing
  busy times.

**Editing in Google:**

- Moving or renaming a Hi event in Google changes the Hi plan.
- Deleting a personal plan's event deletes the plan. Deleting a shared plan's event marks you **Can't**.
- A new event made in the "Hi" calendar becomes a personal Hi plan.
- If both sides changed, the newer change wins.

**Local development:** with the emulators and no `GOOGLE_OAUTH_CLIENT_SECRET` set, the functions use a pretend Google
with a few sample events, so the whole flow can be tried offline. The e2e test does this.
