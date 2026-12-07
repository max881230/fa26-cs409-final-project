# Job Application Helper

Find software engineering roles, track where you’ve applied, and turn recruiting emails into interviews and deadlines on your calendar.

## Try the demo

Choose **Open demo** on the sign-in screen. You’ll get the workspace of a UIUC CS undergraduate looking for a new-grad role. The jobs, messages, and meeting links are synthetic. You can try the full review flow without connecting a personal account. To run the app on your own computer, follow the [local setup](server/README.md#run-locally).

1. Open **Updates** and select Figma’s **Technical interview invitation**. Check the proposed stage and the interview time, then choose **Confirm update**.
2. Open **Calendar**. On November 19, 2026, you’ll see the Figma interview at 2:00 PM Central if you kept the suggested time. Its sample meeting link appears under **Schedule**.
3. Open **Applications** and select Figma. The stage now reads **Interviewing**. Add a preparation note. You can return to the same demo workspace in this browser while its demo cookie is available.

Use the sun or moon button in the header to switch between Light and Dark. Your browser remembers the choice for both the demo and your personal workspace.

To start the demo over, select the reset icon next to the theme button and confirm **Reset demo**. This restores the original sample data and Discover preferences. Your theme choice carries over.

## Find and track roles

- In **Discover → Preferences**, save your career level, preferred location, and work arrangement. Roles that meet the most saved preferences appear first. **Perfect match** means a role meets every preference you set. Use **Search roles** or **Filters** to narrow the results.
- Personal accounts get software roles from the [SimplifyJobs new-grad board](https://github.com/SimplifyJobs/New-Grad-Positions) and the [Pitt CSC internship board](https://github.com/SimplifyJobs/Summer2027-Internships). The server refreshes the shared feed daily and Discover shows the last successful refresh. The demo uses a fixed sample catalog and an illustrative timestamp.
- Choose **Save to tracker** to keep a role, or **Apply** to open the employer’s site. When you return, choose **Yes, I applied** if you submitted an application. Once you track a listing, it moves out of Discover and is available in **Applications**.
- Choose **Skip** to hide a listing. To bring it back, open **Skipped** and choose **Restore**.
- In **Applications**, open a role to change its stage, save preparation notes,
  check its next event, or remove it. In **Updates**, you can also enter a company
  and role when confirming a suggestion for an untracked application.

## Use your Gmail and Google Calendar

Choose **Sign in with Google** when available. Gmail and Calendar are optional connections. Use the same Google account for sign-in and each connection.

| To do this | In the app |
| --- | --- |
| Import recruiting mail | In **Updates**, choose **Connect Gmail**. The app checks recent inbox mail and then looks for new messages while the server runs. It sends recruiting email text to the configured model provider for extraction. |
| Review a suggestion | Open **Needs review** and expand **Source message** to read the email. Check the application, stage, date, and time zone. For a reschedule, check **Original event**. Choose **Confirm update** to save, or **Ignore** to dismiss. Each decision is final. |
| Automate clear matches | Enable **Auto-confirm clear matches** in **Updates**. Review is the default. Ambiguous matches and suggestions to create a new application still need your decision. |
| Export events | In **Calendar**, choose **Connect Google Calendar**. Confirmed interviews and deadlines sync to your primary Google Calendar. A reschedule updates the existing event. Date-only deadlines appear as all-day events. |
| Find the meeting or assessment | Open **Calendar → Schedule** or the application’s next step. The link appears when the recruiting email supplied one. |

Use **Disconnect Gmail** or **Disconnect Google Calendar** in the corresponding tab to pause that connection. Previously saved updates remain in your workspace. If Calendar shows events waiting to sync, use **Retry sync**.

## Set up or contribute

For installation, demo data, provider configuration, and test commands, see the
[setup guide](server/README.md). The [architecture guide](docs/architecture.md)
describes the running FastAPI and PostgreSQL app. If you are moving the backend
to JavaScript, start with the [migration handoff](docs/backend-migration.md) for
the API inventory, migration order, and acceptance checks.
