# Burrow guide

Every feature in detail. To install and configure Burrow, see [Self-hosting](self-hosting.md).

- **Writing:** [the editor](#writing), [tables](#tables), [dashboards](#dashboards)
- **Organising:** [pages and files](#pages-and-files), [databases](#databases), [search](#search), [version history and trash](#version-history)
- **Working with others:** [comments](#comments), [mentions and reminders](#mentions-and-reminders), [sharing](#sharing), [accounts](#accounts-and-settings), [other Burrows](#between-burrows)
- **Everything else:** [install as an app](#install-as-an-app), [connect Claude](#connect-claude), [printing and export](#printing-and-export), [coming from Obsidian](#coming-from-obsidian)

## Writing

A page is made of blocks. Type `/` to pick one from a menu, or use a [Markdown shortcut](#editor-shortcuts):

- headings 1–6, bullet and numbered lists, checkboxes, toggles, quotes and dividers;
- callouts (`> [!NOTE]`, or foldable `> [!tip]+ Title`);
- code blocks with highlighting, [tables](#tables), and [dashboards](#dashboards) computed from them;
- [mermaid](https://mermaid.js.org) diagrams, and LaTeX math (`$…$`, `$$…$$`) rendered with [KaTeX](https://katex.org).

**Moving and changing blocks.** Hover a block for **⋮⋮** at its left. Drag it to move the block with what's nested under it, or click it to turn it into another kind of block, duplicate it or delete it. To move several blocks at once, select across them and drag the **⋮⋮** of any of them; Duplicate and Delete in its menu work on the whole selection too. You can also copy a selection as Markdown, and undo or redo every change.

**Formatting.** Text can be **bold**, *italic*, ~~struck through~~, `code`, coloured or highlighted, from the bar over selected text (⌘⇧H highlights). Colours and highlights are written as Obsidian reads them: `==text==` and `<span style="color: …">`.

**Links.** Link to a page with `[[` or ⌘K. Renaming or moving a page rewrites every link to it.

**Saving** is automatic. If someone else changed the page since you opened it, you're asked instead of silently overwriting their work.

### Editor shortcuts

Type `/` to pick a block type from a menu, or type these at the start of a line:

| Type | Get |
|---|---|
| `# ` `## ` `### ` | Heading 1–3 |
| `- ` or `* ` | Bullet list |
| `1. ` | Numbered list |
| `[] ` / `[x] ` | Checkbox |
| `> ` | Toggle |
| `" ` | Quote |
| `--- ` | Divider |
| ```` ``` ```` + space | Code block |
| ```` ```mermaid ```` + Enter | Diagram |
| `$$` + Enter | Math block |
| `\| a \| b \|` + Enter | Table with headers a, b |

Inside a line, `**bold**`, `*italic*`, `` `code` ``, `~~struck~~`, `==highlighted==` and `[text](https://…)` turn into formatting as you finish typing them. ⌘/Ctrl+Z right after brings the symbols back.

Keys: **Tab** / **Shift+Tab** indent and outdent. **⌘/Ctrl+B / I / E / K** make text bold, italic, inline code or a link; **⌘/Ctrl+Shift+S** strikes it through. **⌘/Ctrl+Enter** ticks a checkbox. **⌥/Alt+↑/↓** move a block with what's nested under it, and **⌘/Ctrl+D** duplicates it. **⌘⌥1–3** (Ctrl+Shift+1–3 on Windows and Linux) turn it into a heading, and **⌘⌥0** (Ctrl+Shift+0) turns it back into text. **⌘/Ctrl+S** saves now. **⌘/Ctrl+P** opens the quick switcher and **⌘/Ctrl+Shift+F** search. **⌘⌥N** (Alt+N on Windows and Linux) makes a new page, and **⌘⌥T** (Alt+T) opens [today's journal page](#journals). **⌥/Alt+F** adds the page to Favorites or removes it. In a table, **⌘/Ctrl+Shift+↑/↓** insert a row, and **⌘/Ctrl+D / R** fill down or right. **⌘/Ctrl+.** hides the sidebar and shows it again; drag its edge to make it wider or narrower (double-click for the usual width). Press `?` when you're not typing for the full list. Burrow is light or dark as your system is; **Settings → Profile → Appearance** picks one for the device. On a phone, a toolbar above the keyboard has indent, outdent, to-do, the block menu, link, undo, redo and Done.

### Synced blocks

A synced block is the same block on several pages, and you can edit it on any of them.

1. Choose **Copy as synced block** in a block's **⋮⋮** menu. It works on a paragraph, a list item with what's nested under it, a to-do, table, quote, callout, code or math block, or a heading with its section.
2. Paste it on another page. It shows there in place, and every edit goes to the original.

Hover a copy for **Open**, **Copy** and **Unsync** (this copy becomes ordinary blocks again). Rename a synced heading and its copies and links follow.

It's saved in Obsidian's syntax. The original gets an id at the end of its line (`^contact`, shown as a small ↻), or on the line after a table and the other blocks; a heading needs none. A copy is `![[Page#^contact]]` or `![[Page#Heading]]` on a line of its own. A whole page embedded that way, `![[Page]]`, shows the same way.

## Pages and files

**The sidebar** is a folder tree with drag and drop, renaming, upload, and new pages and folders. What you share is marked, with who has access in its tooltip. **Add to Favorites** in a **⋯** menu pins a page, folder or database to the top; each account has its own favorites, kept on the server. **Duplicate** copies a page beside it.

**Several at once.** ⌘ or Ctrl and a click select more rows, Shift and a click everything between; on a phone, hold a row, tap **Select**, then tap the others. Drag any of them to move them all, or use **Move** and **Trash** at the bottom of the sidebar. **Move to** is in every row's **⋯** menu too.

**Into a shared folder.** Drag your own pages, files or folders into a folder someone shares with you (with editing). Burrow asks first, as everyone there will see them. Earlier versions and comments stay private, with the originals in your trash. What others share with you can't be moved into your own notes.

**Images and files.** Paste or drop files to upload them, or type `/file` to pick them. `![[image.png]]` shows the image, PDFs get a preview, and every attachment opens in a viewer. Excalidraw drawings (`![[Plan.excalidraw]]`) show as pictures too; click one to open it, and again to enlarge it and drag it around.

**Pages inside pages.** `/page` (or **New page inside**) adds a page inside the open one. On disk that's a folder holding a page or base of its own name (`Ideas/Ideas.md`, `Projects/Projects.base`). It shows as one item, like a Notion page or database: it opens on click and folds open to show what's inside. Renaming one renames its folder too. The path at the top of the window links to the parent pages.

**Pages with the same name.** Two rows, or any two pages in a folder, can share a name. When a name is taken, the page's file gets a short id (`Kickoff 3c1d.md`) and the name goes in its `aliases`. Burrow shows "Kickoff" everywhere and Obsidian finds it as `[[Kickoff]]` too, though Obsidian's own file list shows the id. Renamed to a free name, it gets a plain file name again.

**Properties.** A page's front matter shows as an editable panel: text, select, multi-select, list, checkbox, date, links and web addresses.
- Click a property's icon to change its type. In a database that changes the column too.
- Drag a property by the handle at its left to reorder it, or focus the handle and use ↑/↓, or **Move up** and **Move down** in its type menu. In a database every row and template takes the new order; the table's columns keep their own order in each view.
- A page in a database uses the database's select columns. Any other page keeps a select's options beside it in its front matter (`status.options`).

**Locked folders.** Put a password on a folder from its **⋯** menu. Until it's unlocked in this browser, the folder shows without its pages, and nothing inside is served, searched or listed in tables. That goes for everyone, you included; people you share it with need the password too. It locks again after 15 minutes without use, or with **Lock now**. Files on disk stay plain Markdown, so Obsidian and Syncthing are unaffected.

## Databases

A database is a folder of pages shown as a table. Each row is a page, and each column is a property of those pages. **New database**, or `/database` right inside a page, makes one.

It's saved as an Obsidian `.base` file, with table, card and list views you can edit in place and columns you can resize. A `.base` file can also collect pages from anywhere in your notes with filters. The headings of a grouped view fold.

### Columns

In a folder's own database (`Projects/Projects.base`), a new column is put in every page, and in its templates and new pages, empty until filled in. From a column's menu, or from inside one of its pages, you can:

- **Rename** a property: it's renamed in every row and template, and wherever the base uses it (columns, sorting, grouping, filters, formulas).
- **Change its type:** every row's value is converted, and values that don't convert are kept.
- **Delete** it (its ✕ in a page, or **Delete property** in the column's menu): Burrow asks first, then removes it from every row and template and from the table.

Each changed page gets a history entry.

### Formulas

**Insert column → Formula** takes a formula typed the spreadsheet way, naming columns as they're shown:

| Formula | Gives |
|---|---|
| `=Price * Qty` | one column times another |
| `=DAYS(Due, TODAY())` | days between two dates |
| `=IF(Done, "✓", "")` | a tick when Done is checked |
| `=ROUND(Hours / 8, 1)` | a number rounded to one decimal |

It shows the first row's result as you type, and says what's wrong when something is.

The functions are SUM, AVERAGE, MIN, MAX, COUNT, ROUND, ROUNDUP, ROUNDDOWN, INT, ABS, IF, AND, OR, NOT, TODAY, NOW, DAYS, DATEDIF, YEAR, MONTH, DAY, LEN, UPPER, LOWER, TRIM and CONCAT. A formula typed without `=` is an Obsidian formula, kept as written.

**Where results are saved.** In a folder's own database, a formula column is a property too. Burrow works out each page's value and saves it in the page (`days: 14`), so Obsidian and anything else reading the file see it.
- An existing column can become one: pick **Formula** in its **Property type** list. Picking another type makes it a plain property again, with its last values.
- Values update when the page's other properties change, in the table or on the page, and when the table is opened (for `TODAY()`).
- They're read-only, marked ƒ on the page. The formula is kept in the `.base` file, as `computed` beside the property.

In a base that collects pages with filters, results are worked out when it's shown and not written to the pages. Either way the formula is saved as the Obsidian formula it means, so Obsidian computes the same.

### Totals

Point just under a table and click **Calculate**, or pick it from a column's menu, for a total: Sum, Average, Median, Min, Max, Range, Earliest, Latest, Checked, Filled, Empty or Unique. They're saved in the view's `summaries`, as Obsidian does.

### Relations and rollups

A **Relation** column links each row to pages of another database. Pick the database when you add it, then click a cell to tick pages. It's stored as a plain list of `[[links]]` in the page's front matter.

A **Rollup** column (from **Insert column**) works over a relation: **SUM**, **AVERAGE**, **MIN**, **MAX**, **COUNT** pages, **COUNTA** values, **COUNTUNIQUE**, checked count or percentage, or just show the values. **Edit rollup** in its column menu changes it. It's saved as an ordinary formula in the `.base` file (`list(tasks).map(value.asFile().properties.hours)…`), so Obsidian computes the same numbers.

### Templates

A database's **New ▾** lists the pages in its `Templates` folder. A new row starts as a copy of one, with `{{title}}`, `{{date}}` and `{{time}}` filled in.

### Journals

A journal is a database whose pages are days, newest first. **New journal** in the **⋯** beside **New page**, or in a folder's **⋯**, makes one anywhere.

- Its **New** makes a page named for today from the journal's template; rename it for another day. A day's page steps to the days before and after it.
- Files are named by date (`Diary/2026-12-08.md`) and shown as "Tue 8 Dec 2026", day first, everywhere a page's title appears.
- In the sidebar the newest month's days come first, and older months and years fold away; the files stay in the one folder. The journal's table groups by month the same way, with the newest month open.

On disk it's a base with `journal: true`.

## Comments

Select text and click **Comment** above it, or press ⌘⇧M / Ctrl+Shift+M, to start a thread. On a phone, tap **Comment** in the keyboard bar, or at the bottom of the screen on a page you can only view. The speech-bubble button at the top opens the comments panel, where you can reply, **Resolve** or **Reopen** a thread, and edit or delete your own messages. The owner can delete any.

Anyone who can see a page can comment on it: you, users, and people you shared with by name. Plain links can't.

Comments are kept beside the page in `.burrow/history/`, never in its Markdown, so Obsidian doesn't see them. They move, go to the Trash and come back with the page. A thread whose text was deleted is listed under *On text that's no longer on the page*.

## Mentions and reminders

Type **@** in a page to mention a person (`@sam`; `@owner` is always the owner), add a date or a reminder, or link a page. What you type after it filters the list, and is read as a date too: *tomorrow 3pm*, *fri*, *next week*, *dec 10*.

- **People** you mention get it in their **Inbox**, in the sidebar, if they can see the page. If they can't, Burrow offers to share it with them. Mentions in comments count too.
- **Dates and reminders** are written as the Obsidian Tasks plugin writes them, `📅 2026-12-10` and `⏰ 2026-12-10 15:00`, so the file stays plain Markdown. Click one to change it.
- **A reminder** goes to whoever set it, and anyone mentioned on its line, at its time in their time zone (on a page from another Burrow: the time where its owner is). Reminders written in Obsidian go to the owner of the folder they're in.

**Notifications on this device** in the inbox sends them to your phone or computer as well, even while Burrow is closed. This uses Web Push, so Burrow has to be on HTTPS, and on an iPhone it has to be added to the Home Screen.

## Search

**⌘P** (or **⌘O**) opens the quick switcher: type a few letters of a page, file or folder (they don't have to be next to each other) and press Enter. With nothing typed it lists recent pages; **Shift+Enter** creates a page with the name you typed.

**⌘⇧F** (or **Search** in the sidebar) searches every note: titles first, then headings, properties and text, with each match highlighted and a click opening the page at that spot. Accents don't matter. The query takes:

- `"exact phrase"`, and `-word` to leave notes out
- `in:Folder` or `in:"Folder name"` for a folder and its subfolders
- `tag:project` for a tag in properties or a `#tag` in the text (`tag:project` also finds `project/burrow`)
- `status:done`, `status:"in progress"` or `status:` for a property's value, or for having it

The Folder, Tag and Property buttons under the box add these for you. Visitors and users only ever search what they can see.

## Version history

The clock button next to **Share** opens a page's history: earlier versions grouped by day, with who made them. Pick one to see what changed against the current text (or the whole version), and **Restore** it; the text it replaces is kept as a version too. A version is saved before an edit when the last one is over five minutes old or someone else made it. History follows pages when they're renamed or moved, and comes back with them from the trash. Owners and people who can edit a shared folder see history; view-only links don't. In a folder shared with you, it starts when the folder was shared.

Deleted pages, folders and files go to the **Trash** (empty folders and databases are just deleted), where you can preview them, restore them with their history, or delete them for good.

Everyone has a Trash of their own. In a folder you share, whoever can delete can also restore: they see what was deleted there since you shared it, and who deleted it. Only you can delete those for good. Pages deleted in a folder from another Burrow are under that Burrow's name at the top of the Trash. What was deleted from a locked folder shows once you unlock it.

## Install as an app

Burrow has light and dark themes and a phone layout with a toolbar above the keyboard. It's also an installable web app (PWA) with its own icon. On an iPhone or iPad, open it in Safari and tap **Share → Add to Home Screen**. On Android, Chrome's **⋮ → Add to home screen**. On a desktop, Chrome or Edge's install button in the address bar, or Safari's **File → Add to Dock**.

- It opens in its own window and fits around the notch and home indicator.
- On iOS the installed app has its own login, separate from Safari, so you log in once in the app.
- It opens on the page you had open last, scrolled to where you were on it (remembered on each device).
- A small service worker (`/sw.js`) keeps the app shell (the page, its scripts and styles, the icons) so the app still opens offline. The page is fetched from the network first, so a new server build shows up right away; the scripts and styles of a build live under `/assets/v-<build>/` and are cached for good. The worker never stores notes, files, API responses or share pages. It needs HTTPS (or `localhost`).
- **Offline:** signed in with an account, the app keeps working without the server. It starts from what this device remembers (your account, the sidebar, copies of the pages you've opened plus your favorites and recent pages), and edits made offline are kept on the device, even if you close the app, until the server is back. A page that changed elsewhere in the meantime keeps both: yours is saved beside it as *Name (offline copy)*. Databases, search, history and sharing need the server. Logging out removes everything stored on the device.
- Scripts and styles are sent gzipped (made at build time with the system's `gzip`).
- Installing from a share link opens the app at `/`, which is the login.

## Sharing

Click **Share** on a page, or **⋯ → Share** on a folder or file. The owner and every user can share what they own: the owner their notes, a user the pages and folders in their **My notes**. There are three ways to share.

**With someone who has an account.** Under **People with access**, type their exact username and press Enter (or **Add**). Burrow shows the name that goes with it so you can check it's the right person, then you pick **Can view** or **Can edit** and **Share**. There's no list of accounts to browse: people you've shared with before, and anyone who made an account from your invite, are suggested as you type, and an unknown username says "No account with that username". What you share shows up in their sidebar under **Shared with you**, grouped by who shared it ("From Maja"). Sharing more with the same person adds to what they already have.

**With an invite.** For someone without an account here: **Invite them** (or **New invite** in **Sharing**) makes a link with a name, default access, optional password and expiry, and you can add more pages to it from **Add to an invite** until it's accepted.
- The invite opens nothing by itself. It says "Anna invited you" and what's on it (the items' own names, never where they sit in your notes or the name you gave them), with **Create account** and **Log in and accept**. Someone already signed in gets **Accept** or **Not now**.
- Accepting uses it up: what was on it becomes a share with their account, in your **Sharing** under People, and the link says "This link has already been claimed" from then on. From then on you share with them by username.

**Anyone with the link.** A one-off link to a single page or folder: **Can view** or **Can edit**, an expiry (never, 1 day, 7 days or 30 days) and an optional password. A folder link shows just that folder; a page link opens the page on its own. Someone signed in with an account here who opens your link is asked **Add "Rome" to your space?** **Add to my space** claims it: it becomes a share with their account (same access, in their sidebar under **Shared with you**, and in your **Sharing** under People), and the link opens nothing for anyone else from then on ("This link has already been claimed"). **View only** opens it like anyone else would, and the link stays open. You aren't asked about your own links, and the owner isn't asked about users' links. Your **Inbox** tells you when someone claims your link ("Kim added Rome to their space") or accepts your invite ("Kim accepted your invite to Rome and Diary").

The same rules hold for every kind:
- Each item has its own access, **Can view** or **Can edit** (files are always view-only). Change it with the dropdown, or remove it with **×** (with **Undo**).
- In an edit folder, people can add, rename and delete pages; the items themselves stay fixed. Pages someone deletes from your folder go to the trash, where they and you can restore them.
- You share pages, folders and files, never all your notes at once (the owner's whole vault, a user's whole **My notes**). Links made that way by an older Burrow keep working until you revoke them.
- Only the owner of an item can share it. Edit access to someone's folder doesn't let you share it, or anything in it: **Share** says "Only the owner can share this".
- Version history shows each person's display name, and "You" for your own edits. A link visitor shows as "Shared link".
- What users share with each other stays between them. The owner sees only what's shared with the owner.

**Sharing** in the sidebar lists everything you share, and nothing anyone else does: two sections. **People:** those with an account (their items, access, and **Remove**), then invites not accepted yet ("Invited · not accepted yet": the link, items and access; **⋯** to rename it or change the default access, expiry or password; **Revoke** to end it), and **New invite**. **Links:** one-off links. Shares follow the items when you rename or move them, and lose them when you delete them. In your sidebar, items you share carry a small marker (its tooltip says who), and **Share** reads **Shared** on any page someone can see.

## Accounts and Settings

Click your name at the bottom of the sidebar to open **Settings**:
- **Profile:** your display name (shown to others next to your edits and above what you share with them; empty shows "Owner"), username and password, and **Log out**. Leaving the username empty at login also logs you in as the owner.
- **Users** (the owner): who has an account, **New user** (name, username, password, and optionally one of your invites, which it accepts), and two switches:
  - **Let people create an account from an invite** (on): invites offer **Create account**. Off, only people with an account can accept them.
  - **Let users send invites** (off): users can invite people to their own notes too. Off, they share with people who already have an account.

  Each user's **⋯** resets their password or deletes the account. Deleting keeps their private notes on disk, where no one can open them, and ends everything they shared and everything shared with them.
- **Claude:** connections that let Claude read and write your notes (see [Connect Claude](#connect-claude)).
- **Connected Burrows** (the owner): other people's Burrows this one is connected to, to share between them (see [Between Burrows](#between-burrows)).
- **About:** the version and the `BURROW_*` settings in use.

A user logs in with their username and password and gets:
- **My notes**, a private space of their own. Only they, and the people they share with, can see it: it isn't in your notes, search, exports or trash. What they delete there goes to a trash of their own.
- **Shared with you**: what others shared with their account, grouped by who shared it.
- **Sharing**, the same as yours, for what they share from My notes.

Anyone with an invite can make an account with it, as the switches allow; the account gets what's on the invite. The invite is used up: from then on it opens nothing, for them or anyone else they may have passed it to, and they log in instead. The same goes for an invite you give an account yourself, under **New user**. Passwords are stored as salted PBKDF2-SHA256 hashes, and repeated wrong passwords lock that account's login for a minute. Looking up usernames in the Share dialog is limited to 20 a minute, so it can't be used to list accounts.

When a user shares with you, the owner, it shows up in your sidebar under **Shared with you**, below your notes. These pages live in that user's space, not in your notes folder.

### Between Burrows

Two people who each run a Burrow can share with each other. The owners connect the two Burrows once:
1. One owner opens **Settings → Connected Burrows → Invite**, checks the address the other Burrow reaches theirs at, and sends the invite (`burrow-pair:https://…`) in a message. It works once, for a day. The address can start with `http://` or `https://`, and a self-signed certificate is fine: the two Burrows encrypt and check everything themselves.
2. The other owner pastes it under **Join with an invite**. Both Burrows now list each other, and **⋯ → Disconnect** on either side ends it for both (if they end a one-way connection, disconnect on yours too).

Leave out your Burrow's address when joining and the connection is **one-way**: they share with you, and can't see any of your notes. They do see your name and username, and those of anyone else on your Burrow they share with. Mentions, comments and reminders work as usual. They can share with you, the owner, by username; anyone else on your Burrow adds a link they send.

If a Burrow gets a new address (or moves from http to https), its owner clicks **Did this Burrow move to a new address?** (under the list) to tell the connected ones (not the one-way ones: ask their owners to change it); their owners see the new address and click **Use the new address**. An owner can also change it themselves with **⋯ → Change its address**. Either way the other Burrow has to answer at the new address with the key the two agreed on, so the connection can't be moved to some other server.

Then you can share with someone who has an account on the other Burrow: in **Share**, type their username and press Enter. Burrow asks the connected Burrows too, and shows who it found and where ("@bo · Bo's Burrow"); if the username is taken here as well, you pick which one. What you share shows up in their sidebar under **From other Burrows** and in their **Inbox** ("Anna shared Rome with you"). There's no link to send, and none that opens in a browser. Sharing more with them adds to it, and **Remove** in your Sharing list takes it out of their sidebar.

Links work too: anyone with an account on one can open what the other shares with them: make a link there as usual (**Anyone with the link** or an invite) and send it. In your Burrow, **⋯ → Link from another Burrow** adds it. That claims it for you: it becomes a share with your account, the same as if they had shared with you by username. It shows in your sidebar under **From other Burrows** (with anything else they share with you), opens in your own Burrow, and can be edited when the link allows it. A password link asks for its password once, and becomes yours once it's unlocked. Whoever shared it sees you under People in their **Sharing** list ("@bo · Bo's Burrow"), and the link opens nothing anywhere else from then on ("This link has already been claimed"). Links added by an older Burrow are claimed for that Burrow instead ("Added to Bo's Burrow"); removing one of those from your sidebar frees it.

How it's kept safe:
- **Connections:** a Burrow only connects to addresses its owner approved, checks them on every request, follows no redirects, and reads only answers sealed with the key the two Burrows agreed on when they connected (XChaCha20-Poly1305; the invite's secret never crosses the network), over http and https alike. Old or repeated requests are refused.
- **Storage:** nothing from the other Burrow is stored, only the links.
- **What a link can do:** it can do no more than in a browser, and only the share's own pages are reachable through it.
- **Files** are served the way Burrow serves its own: typed by their name, never shown as web pages, SVGs sandboxed.

Pages from other Burrows work like your own in most ways:
- **Search** and the **quick switcher** find them too, under "From Anna's Burrow".
- You can add them to your **Favorites**.
- You can **comment** on them. Edits and comments show there as "Bo · Bo's Burrow".
- **Mentions** reach across: when Anna types `@bo` on a page she shares with Bo's account, or in a comment on it, Bo gets it in his Inbox (and as a push notification), and it opens the page in his Burrow. If his Burrow is off, it gets there once it's back. A reminder Bo sets on her page comes to him, at that time where Anna is. The `@` picker lists him as "@bo · Bo's Burrow". Accounts on your own Burrow come first if a username is taken in both.

Offline copies leave pages from other Burrows out for now, and uploads to them are limited to 5 MB.

## Connect Claude

Burrow is an MCP server, so Claude can search, read and write your notes. Under **Settings → Claude**, **New connection** gives you an access token, once, for one device. Name it after the device, so you can tell them apart, and choose **Can read and edit** or **Read only**.

- **Claude Code:** the connection shows the command to run on the device:
  `claude mcp add --transport http burrow http://192.168.1.20:8080/mcp --header "Authorization: Bearer burrow_…"`
- **Claude Desktop:** **Download extension** gives `burrow.mcpb`. Open it with Claude Desktop and paste the token when it asks.

Each runs on the device and talks to Burrow directly, so a server on your home network (`http://192.168.x.x:8080`) works. claude.ai and the Claude phone apps can't use it: they connect from Anthropic's servers, which can't reach your network.

A connection acts as the account that made it, with limits:
- **It can** search, list and read what the account can see (a long page part by part), list recently changed pages and the tasks on every page, create pages (and the folders on the way), create up to 50 pages in one go, add to the end of a page or of one of its sections, replace an exact piece of a page's text, and set a page's properties. A search also gives a link to each page it finds, so an app can show the pages as results of their own. A heading it renames takes the links to it along, as in the editor.
- **It knows databases:** it can make a folder a database, add a row from one of the database's templates (filled in as **New ▾** does, `{{title}}`, `{{date}}` and `{{time}}` included), and add templates to its `Templates` folder. It adds (also as a formula), renames, retypes, deletes or reorders a database's properties in every row and in the table at once, as the web app does. It adds views and changes their columns, filter, sorting, grouping and row limit; deleting a view is up to you. To answer questions about a database it reads a view as the table shows it, or the rows by a filter and sort of its own. In a [journal](#journals) it names days by their date.
- **It can also** move and rename pages, folders, databases and files (links follow, and a page with pages inside or a database goes with its folder), find what links to a page, look at images and read text attachments (CSV, TXT, Excalidraw), download any attachment and add new ones (Claude Code moves the files with `curl`), read, add, reply to and resolve comments, and list, read and restore a page's earlier versions.
- **It can't** share anything, delete your pages, rewrite a whole page, or open a password-locked folder (even one you've unlocked in your browser).
- **It can put a page in the trash** only if it created that page itself in the last day and nobody has changed it since.
- **In folders others share with you** it can do what you can. It can also move one of your own pages or files into a shared folder: a page's earlier versions and comments stay private, with the original in your trash.
- **Every change is in the page's history**, marked "via" the connection's name, and the text from before a connection's first change is always kept.
- **@mentions it writes notify people**, as yours do.

**⋯** on a connection renames it, switches it between read only and editing, or revokes it; a revoked token stops working at once. Tokens are stored as SHA-256 hashes in `.burrow/mcp.json`, and deleting an account revokes its connections. Burrow speaks MCP 2026-07-28 and the earlier versions back to 2025-03-26 at `POST /mcp`.

## Printing and export

The **⋯** button in the page's top bar has **Print** and **Export › Markdown / HTML / PDF**. Visitors get it too, for what their link shows; an attachment's menu has **Download**.

- **Print** and **PDF** wait for images, diagrams, formulas, dashboards and base views to finish, then open the print dialog (for a PDF, choose *Save as PDF*). On paper the page is light even in dark mode, the app around it is hidden, collapsed toggles and folded callouts print open, properties print as a list, wide tables shrink to the paper and code wraps.
- **Markdown** downloads the note's file exactly as stored.
- **HTML** saves one file that looks like the read-only page: styles inline, images embedded (up to 10 MB in total), diagrams as SVG, math fonts only when the page has math, no scripts. Links to other notes become plain text.
- **Export folder (.zip)** in a folder's **⋯** menu (or **Export all notes** in the **⋯** beside **New page**) downloads the folder with its notes and attachments, without `.burrow` and other hidden files. A folder link can export its folder; a page link can't.

## Tables

Tables are ordinary Markdown tables.

- **Rows and columns:** hover a table for **+** below and to its right to add one at the end, or a small **+** on the edge between two to insert one there. The **⋯** menu above the table, or a right-click, has the rest, with number formats and width.
- **Checkboxes:** start a cell with `[ ]` or `[x]` (or type `[]` and a space) for a checkbox you can click. A cell that is only a checkbox counts as TRUE or FALSE in formulas.

Cells that start with `=` are formulas: `=B2*C2`, `=SUM(D2:D9)`, `=IF(D7>300, "Over", "OK")`, references to other tables on the page by name (`=SUM(Trips!B2:B4)`, `='Weekly shopping'!D7`): a table's own name from its **⋯** menu → **Name** (kept as `<!-- burrow:name Trips -->` above it), else the heading above it, and the usual functions (SUM, AVERAGE, IF, SUMIFS, XLOOKUP, INDEX/MATCH, ROUND, dates and text). Write `\=` for a cell that should start with a literal `=`.

**Selecting and filling cells**, as in a spreadsheet:
- **Select** by dragging across cells, Shift+clicking another cell, or Shift+arrow keys. With the cursor in a table, press a column's letter or a row's number to select it, and drag along them for several; a column is the cells below its header. A bar above the table shows the selection's **Sum**, **Average** and **Count**.
- **Copy** gives tab-separated values that paste into Excel, Numbers or Google Sheets. **Pasting** a block of cells fills them in from the selected corner, adding rows and columns as needed; one value pasted over a selection goes into every cell. **Delete** empties the selection.
- **Pick cells for a formula:** while a formula cell is open, click a cell to put its reference in at the cursor (`B2`), drag for a range (`B2:E2`), press a column's letter (`B:B`) or a row's number, or click a cell in another table for `Name!B2`. A `,` (inside brackets) or `+` goes before it when needed, and clicking again right away swaps the reference. Leave the formula with Enter, Tab or Esc, or by clicking outside the table.
- While you edit a formula or a formatted number, the columns keep their widths; a longer formula shows on one line over the cells beside it.
- **Fill:** drag the small square on the corner of the cell you're in over the cells to fill, or press ⌘D (fill down) / ⌘R (fill right) with cells selected; Ctrl on Windows and Linux. Formulas move with each cell (`=B2*C2` becomes `=B3*C3`); `$` keeps a part fixed. On a phone, **Fill down** in the cell's menu fills the empty cells below.

Table settings are kept in hidden HTML comments on their own line right above the table, so other markdown viewers ignore them:

- `<!-- burrow:wide -->` stretches the table to the text width, `<!-- burrow:extra-wide -->` to the page width (**Width** in the table menu: the **⋯** above a table's top-right corner, or right-click a cell).
- `<!-- burrow:format B=kr:0 C=%:1 D=num:2 -->` gives columns a number format (**Format** in the table menu). Each entry is `COLUMN=KIND[:DECIMALS][:pre|:suf]`, columns by letter (`A`, `B`, …, `AA`):
  - `num`: a number with thousands separators;
  - `%`: a percentage (0.34 shows as `34 %`; a cell written `34 %` is 0.34);
  - a currency: `kr`, `NOK`, `$`, `€` or any other 1–8 characters without spaces that don't start with a digit. A symbol goes before the number (`$1,234`), letters after it (`1.234 kr`); add `:pre` or `:suf` to change that;
  - `DECIMALS`: `0` to `4`. Without it a number shows as many as it needs, at most 2.

  Every number in the column shows in its format, literal or formula result, with the page's separators (`48.000,5` on a page that writes numbers that way). Only the display changes: the file keeps your cells as written, and formulas and dashboards use the exact values. Moving, inserting or deleting columns updates the letters.

Both comments can be used together, in either order. A comment burrow can't read is left in the file untouched and shows as text.

## Dashboards

A ` ```dashboard <name> ` block is a live, read-only view that burrow calculates in the browser from the tables on the same page. The file stores only your data and the empty block. Calculators live in `web/dashboard-<name>.js` and must be listed in `web/dashboards.js`, so a note can never load arbitrary code.

- `finance`: balances over time, growth per year and account, a monthly budget, deposit room and a projection, computed from the page's data tables (Accounts, Balances, Salary, Pay, Expenses, Deposits and more).

Words after the name that start with `-` leave sections out: ` ```dashboard finance -budget -ask ` skips the monthly budget and the deposit-room section, for pages that keep those as formula tables instead.

## Coming from Obsidian

Point `BURROW_NOTES_DIR` at an existing Obsidian vault: notes you don't edit stay byte-for-byte identical, and the formats carry over:
- `[[wikilinks]]` (resolved the way Obsidian does, by name or path), `![[embeds]]` with sizes, and Markdown links;
- callouts with titles and fold markers (`> [!tip]- Title`);
- front matter, as editable properties;
- `.base` files, as table, card and list views (filters, formulas, sorting, grouping);
- `==highlights==`, `$math$` and ` ```mermaid ` blocks;
- lists written `-`, `*`, `+`, `1.` or `1)`, and a single new line as a line break.

Footnotes, `%%comments%%` and most HTML show as the text they are.

The `.obsidian` folder is ignored, and burrow keeps its own state in `.burrow`, which Obsidian ignores in turn.
