//! The tools Claude can call, and what each does with the notes.

use super::*;

pub(super) struct Tool {
    pub(super) name: &'static str,
    /// For the Desktop extension's listing.
    pub(super) short: &'static str,
    pub(super) write: bool,
    pub(super) description: &'static str,
    pub(super) schema: fn() -> Value,
}

pub(super) const TOOLS: &[Tool] = &[
    Tool {
        name: "search_notes",
        short: "Search the notes",
        write: false,
        description: "Search the user's notes by words in titles and text. Returns matching pages with the matching lines. Quote a phrase (\"weekly review\"), exclude a word with -word, filter with tag:x or path:Folder.",
        schema: || {
            json!({ "type": "object", "properties": {
                "query": { "type": "string", "description": "What to look for." },
                "limit": { "type": "integer", "minimum": 1, "maximum": 30, "description": "Pages to return (default 10)." }
            }, "required": ["query"], "additionalProperties": false })
        },
    },
    Tool {
        name: "list_notes",
        short: "List pages and folders",
        write: false,
        description: "List the pages and folders, as paths. Databases are marked (database), or (journal) when their pages are days, with their base file and their templates folder (templates). Give a folder to list only what's inside it. Without one it also says which folders you can create pages in, when that isn't all of them.",
        schema: || {
            json!({ "type": "object", "properties": {
                "folder": { "type": "string", "description": "A folder path, e.g. \"Projects\". Leave out for everything." }
            }, "additionalProperties": false })
        },
    },
    Tool {
        name: "read_note",
        short: "Read a page",
        write: false,
        description: "Read a page's Markdown, or a database's .base file (its filters, columns and views). A long page comes in parts, the first with its headings; read on with offset, or read one section with heading.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path, e.g. \"Projects/Plan.md\", or a base file's, e.g. \"Projects/Projects.base\"." },
                "heading": { "type": "string", "description": "Only the section under this heading (its text, without the #)." },
                "offset": { "type": "integer", "minimum": 1, "description": "The line to start at (1 is the first)." },
                "limit": { "type": "integer", "minimum": 1, "description": "How many lines." },
                "exact": { "type": "boolean", "description": "Also give the file's size and SHA-256, and where it has invisible characters (such as non-breaking spaces), to check a copy." }
            }, "required": ["path"], "additionalProperties": false })
        },
    },
    Tool {
        name: "create_note",
        short: "Create a page",
        write: true,
        description: "Create a new page, of up to 1 MB: a long one needs no splitting. Its content is kept exactly as given. Missing folders on the way are created. Fails if the page exists (use append_to_note or edit_note to change it). To add a row to a database, create the page in the database's folder, from one of its templates when it has them: Burrow fills in the template and the properties the database needs, as its New button does.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "Where, e.g. \"Projects/Launch plan.md\"." },
                "content": { "type": "string", "description": "The page's Markdown. Start with the text, not a # title: the file name is the title. With a template, this is added after the template's text, and properties in it (between --- lines at the top) are set among the template's." },
                "template": { "type": "string", "description": "A template's name from the Templates folder beside the new page, e.g. \"Project brief\" for Projects/Templates/Project brief.md." }
            }, "required": ["path"], "additionalProperties": false })
        },
    },
    Tool {
        name: "create_notes",
        short: "Create several pages",
        write: true,
        description: "Create up to 50 pages in one call, e.g. to bring notes in from elsewhere. Each is made as create_note makes it; one that can't be created is reported, and the others still are. Up to 1 MB a page and 6 MB a call.",
        schema: || {
            json!({ "type": "object", "properties": {
                "pages": { "type": "array", "minItems": 1, "maxItems": 50, "items": { "type": "object", "properties": {
                    "path": { "type": "string", "description": "Where, e.g. \"Projects/Launch plan.md\"." },
                    "content": { "type": "string", "description": "The page's Markdown." }
                }, "required": ["path", "content"], "additionalProperties": false } }
            }, "required": ["pages"], "additionalProperties": false })
        },
    },
    Tool {
        name: "append_to_note",
        short: "Add to a page",
        write: true,
        description: "Add Markdown to the end of a page, or to the end of one of its sections.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path." },
                "text": { "type": "string", "description": "Markdown to add." },
                "heading": { "type": "string", "description": "Add at the end of the section under this heading instead (its text, without the #)." },
                "separator": { "type": "string", "enum": ["blank line", "new line", "none"], "description": "What goes between the page's text and yours. A blank line when left out (a new line between two list items). With none, the text is added exactly as given, right after the page's last character; not with heading." }
            }, "required": ["path", "text"], "additionalProperties": false })
        },
    },
    Tool {
        name: "edit_note",
        short: "Change text in a page",
        write: true,
        description: "Replace an exact piece of a page's text. old_text must appear exactly once: read the page first and include enough around it to make it unique. An empty new_text deletes it.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path." },
                "old_text": { "type": "string", "description": "The exact text to replace." },
                "new_text": { "type": "string", "description": "What to put there." }
            }, "required": ["path", "old_text", "new_text"], "additionalProperties": false })
        },
    },
    Tool {
        name: "set_properties",
        short: "Set a page's properties",
        write: true,
        description: "Set properties of a page (a database row's cells): its front matter is changed, or made if it has none, and the rest of the page stays as it is. Properties not named are kept.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path." },
                "properties": { "type": "object", "description": "Names and values, e.g. {\"status\": \"Done\", \"rating\": 4, \"read on\": \"2026-12-27\", \"tags\": [\"a\", \"b\"], \"owned\": true, \"author\": \"[[Ursula Le Guin]]\"}. null empties one." }
            }, "required": ["path", "properties"], "additionalProperties": false })
        },
    },
    Tool {
        name: "create_database",
        short: "Create a database",
        write: true,
        description: "Make a folder a database: a table of the pages in it, one row each, with their properties as columns. Creates the folder if it's missing; the pages already in it become rows. Use this instead of linking pages to a base by hand.",
        schema: || {
            json!({ "type": "object", "properties": {
                "folder": { "type": "string", "description": "The folder, e.g. \"Reading/Books\"." },
                "columns": { "type": "array", "items": { "type": "string" }, "maxItems": 30, "description": "Properties to show as columns after the name, e.g. [\"status\", \"author\"]." }
            }, "required": ["folder"], "additionalProperties": false })
        },
    },
    Tool {
        name: "add_property",
        short: "Add a property to a database",
        write: true,
        description: "Add a property to a database: a column in its table, in every row and template, empty until filled in (set_properties). With a formula, each row's value is worked out and kept up to date by Burrow.",
        schema: || {
            json!({ "type": "object", "properties": {
                "database": { "type": "string", "description": "The database's folder, e.g. \"Books\"." },
                "property": { "type": "string", "description": "Its name." },
                "type": { "type": "string", "enum": ["text", "number", "select", "multiselect", "checkbox", "date"], "description": "Text when left out." },
                "options": { "type": "array", "items": { "type": "string" }, "maxItems": 50, "description": "The choices of a select or multiselect." },
                "formula": { "type": "string", "description": "An Obsidian Bases expression over the row's properties instead of a type, e.g. price * qty, or if(due < today(), \"late\", \"\")." },
                "view": { "type": "string", "description": "The view to show it in (the first when left out)." }
            }, "required": ["database", "property"], "additionalProperties": false })
        },
    },
    Tool {
        name: "change_view",
        short: "Change or add a view of a database",
        write: true,
        description: "Change what a view of a database shows, or make a new view. Only what's given changes. Use it when the user wants the table itself changed; to look something up, use query_database.",
        schema: || {
            json!({ "type": "object", "properties": {
                "database": { "type": "string", "description": "The database's folder, e.g. \"Books\", or a .base file's path." },
                "view": { "type": "string", "description": "The view's name." },
                "create": { "type": "boolean", "description": "Make a new view by that name." },
                "rename_to": { "type": "string", "description": "A new name." },
                "type": { "type": "string", "enum": ["table", "cards", "list"] },
                "columns": { "type": "array", "items": { "type": "string" }, "description": "The columns in order, e.g. [\"file.name\", \"status\", \"rating\"]. file.name is the page's name." },
                "filter": { "type": "string", "description": "Which rows it shows, written as in query_database. Empty for all." },
                "sort": { "type": "array", "items": { "type": "string" }, "description": "What to sort by, e.g. [\"rating desc\", \"file.name\"]. Empty for none." },
                "group_by": { "type": "string", "description": "A property to group by, e.g. \"status\" or \"due desc\". Empty for none." },
                "limit": { "type": "integer", "minimum": 0, "description": "How many rows it shows at most (0: all)." }
            }, "required": ["database", "view"], "additionalProperties": false })
        },
    },
    Tool {
        name: "rename_property",
        short: "Rename a database property",
        write: true,
        description: "Rename a property of a database in every row and template and in its table (columns, sorting, grouping, filters, formulas), in one step. Always use this to rename a database's property; editing the pages one by one leaves the table on the old name.",
        schema: || {
            json!({ "type": "object", "properties": {
                "database": { "type": "string", "description": "The database's folder, e.g. \"Books\", or a .base file's path." },
                "from": { "type": "string", "description": "The property's current name, exactly." },
                "to": { "type": "string", "description": "Its new name." }
            }, "required": ["database", "from", "to"], "additionalProperties": false })
        },
    },
    Tool {
        name: "change_property_type",
        short: "Change a database property's type",
        write: true,
        description: "Set the type of a database's property (its table column) and convert the value in every row and template: \"a, b\" becomes two options for multiselect, \"yes\" becomes checked for checkbox, and so on. Values that don't convert are kept as they are.",
        schema: || {
            json!({ "type": "object", "properties": {
                "database": { "type": "string", "description": "The database's folder, e.g. \"Books\", or a .base file's path." },
                "property": { "type": "string", "description": "The property's name." },
                "type": { "type": "string", "enum": ["text", "number", "select", "multiselect", "checkbox", "date"] }
            }, "required": ["database", "property", "type"], "additionalProperties": false })
        },
    },
    Tool {
        name: "delete_property",
        short: "Delete a database property",
        write: true,
        description: "Delete a property from a database: from every row and template, and from its table. Only when the user asks for it; each page keeps the old value in its history.",
        schema: || {
            json!({ "type": "object", "properties": {
                "database": { "type": "string", "description": "The database's folder, e.g. \"Books\", or a .base file's path." },
                "property": { "type": "string", "description": "The property's name." }
            }, "required": ["database", "property"], "additionalProperties": false })
        },
    },
    Tool {
        name: "reorder_properties",
        short: "Reorder a database's properties",
        write: true,
        description: "Put a database's properties in a new order in every row and template (the order they show in at the top of each page). Properties left out keep their places.",
        schema: || {
            json!({ "type": "object", "properties": {
                "database": { "type": "string", "description": "The database's folder, e.g. \"Books\"." },
                "order": { "type": "array", "items": { "type": "string" }, "minItems": 2, "description": "Property names in the order they should go, e.g. [\"author\", \"status\", \"rating\"]." }
            }, "required": ["database", "order"], "additionalProperties": false })
        },
    },
    Tool {
        name: "query_database",
        short: "Read a database's table",
        write: false,
        description: "The rows of a database, each with its properties: a view as its table shows it, or your own filter and sort. Use it to answer questions about a database (\"which books are still to read?\") instead of reading every page. With a filter and no view, every row is looked through.",
        schema: || {
            json!({ "type": "object", "properties": {
                "database": { "type": "string", "description": "The database's folder, e.g. \"Books\", or a .base file's path." },
                "view": { "type": "string", "description": "A view's name (the first view when left out)." },
                "filter": { "type": "string", "description": "Only rows this is true for, written as an Obsidian Bases expression: status == \"To read\" && rating >= 4, due < today() + \"1 week\", tags.contains(\"work\"), !done, client.isEmpty(), file.mtime > now() - \"7d\", note[\"read on\"] == \"2026-12-01\"." },
                "sort": { "type": "array", "items": { "type": "string" }, "description": "Properties to sort by, instead of the view's own sort, e.g. [\"rating desc\", \"file.name\"]." },
                "limit": { "type": "integer", "minimum": 1, "maximum": 500, "description": "Rows to return (default 100)." },
                "offset": { "type": "integer", "minimum": 0, "description": "Rows to skip, to read on after an earlier call." }
            }, "required": ["database"], "additionalProperties": false })
        },
    },
    Tool {
        name: "recent_notes",
        short: "List recently changed pages",
        write: false,
        description: "The pages changed most recently, newest first, with when. Use it for \"what did I work on this week?\".",
        schema: || {
            json!({ "type": "object", "properties": {
                "days": { "type": "integer", "minimum": 1, "description": "Only pages changed in the last this many days." },
                "folder": { "type": "string", "description": "Only pages in this folder." },
                "limit": { "type": "integer", "minimum": 1, "maximum": 200, "description": "Pages to return (default 20)." }
            }, "additionalProperties": false })
        },
    },
    Tool {
        name: "list_tasks",
        short: "List tasks",
        write: false,
        description: "The tasks (- [ ] lines) on all pages, the ones with a date first, each with its page and line. Tick one with edit_note: - [ ] becomes - [x].",
        schema: || {
            json!({ "type": "object", "properties": {
                "due_by": { "type": "string", "description": "Only tasks due on this day or before, e.g. \"2026-12-31\" (a 📅 date, or else a ⏰ reminder)." },
                "done": { "type": "boolean", "description": "The finished ones instead of the open ones." },
                "folder": { "type": "string", "description": "Only pages in this folder." },
                "limit": { "type": "integer", "minimum": 1, "maximum": 500, "description": "Tasks to return (default 100)." }
            }, "additionalProperties": false })
        },
    },
    Tool {
        name: "backlinks",
        short: "Find links to a page",
        write: false,
        description: "The pages that link to or embed a page or file ([[Page]], [[Page#Heading]], ![[photo.png]] or a Markdown link).",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's or file's path." }
            }, "required": ["path"], "additionalProperties": false })
        },
    },
    Tool {
        name: "read_file",
        short: "Read an attachment",
        write: false,
        description: "Read an attachment: an image is shown, a text file (CSV, TXT, JSON, Excalidraw) returned as text. For any other file (a PDF, audio, video), or any file with download, you get a curl command that downloads it. list_notes lists attachments with their kind.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The file's path, e.g. \"Attachments/plan.png\"." },
                "offset": { "type": "integer", "minimum": 1, "description": "A text file's line to start at (1 is the first)." },
                "limit": { "type": "integer", "minimum": 1, "description": "How many lines." },
                "download": { "type": "boolean", "description": "Get the file itself, to save on this computer." }
            }, "required": ["path"], "additionalProperties": false })
        },
    },
    Tool {
        name: "read_comments",
        short: "Read a page's comments",
        write: false,
        description: "The comment threads on a page: the text each is about, its messages with who wrote them and when, and whether it's resolved.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path." }
            }, "required": ["path"], "additionalProperties": false })
        },
    },
    Tool {
        name: "add_comment",
        short: "Comment on a page",
        write: true,
        description: "Start a comment thread on a piece of a page's text. The page doesn't change; comments sit beside it.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path." },
                "quote": { "type": "string", "description": "The exact text of the page the comment is about (a few words to a sentence)." },
                "text": { "type": "string", "description": "The comment. @username mentions notify people." }
            }, "required": ["path", "quote", "text"], "additionalProperties": false })
        },
    },
    Tool {
        name: "reply_to_comment",
        short: "Reply to a comment",
        write: true,
        description: "Reply in a comment thread (from read_comments). A reply opens a resolved thread again.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path." },
                "thread": { "type": "string", "description": "The thread's id." },
                "text": { "type": "string", "description": "The reply." }
            }, "required": ["path", "thread", "text"], "additionalProperties": false })
        },
    },
    Tool {
        name: "resolve_comment",
        short: "Resolve a comment",
        write: true,
        description: "Mark a comment thread resolved, or open it again.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path." },
                "thread": { "type": "string", "description": "The thread's id." },
                "reopen": { "type": "boolean", "description": "Open it again instead." }
            }, "required": ["path", "thread"], "additionalProperties": false })
        },
    },
    Tool {
        name: "list_versions",
        short: "List a page's versions",
        write: false,
        description: "A page's earlier versions, newest first, with when and by whom. Read one with read_version.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path (or a .base file's)." }
            }, "required": ["path"], "additionalProperties": false })
        },
    },
    Tool {
        name: "read_version",
        short: "Read an earlier version",
        write: false,
        description: "The text of one of a page's earlier versions (an id from list_versions).",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path." },
                "version": { "type": "string", "description": "The version's id." },
                "offset": { "type": "integer", "minimum": 1, "description": "The line to start at (1 is the first)." },
                "limit": { "type": "integer", "minimum": 1, "description": "How many lines." }
            }, "required": ["path", "version"], "additionalProperties": false })
        },
    },
    Tool {
        name: "restore_version",
        short: "Restore an earlier version",
        write: true,
        description: "Put an earlier version of a page back. The current text is kept as a version first, so this can be undone the same way.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path." },
                "version": { "type": "string", "description": "The version's id." }
            }, "required": ["path", "version"], "additionalProperties": false })
        },
    },
    Tool {
        name: "move_page",
        short: "Move or rename a page",
        write: true,
        description: "Move or rename a page, a folder, a database or an attachment. Links to it everywhere follow, and its history and comments go with it. A page with pages inside (Ideas/Ideas.md) or a database moves and renames with its folder. Missing folders on the way are created. A page moved from the account's own notes to a folder someone shares leaves its history in the trash.",
        schema: || {
            json!({ "type": "object", "properties": {
                "from": { "type": "string", "description": "What to move, e.g. \"Inbox/Idea.md\" or \"Books\"." },
                "to": { "type": "string", "description": "Its new path, e.g. \"Projects/Idea.md\" or \"Reading/Books\"." }
            }, "required": ["from", "to"], "additionalProperties": false })
        },
    },
    Tool {
        name: "add_file",
        short: "Add an attachment",
        write: true,
        description: "Add an attachment (an image, a PDF, a CSV…). Give a text file's text, or a tiny file as base64. For any other file on this computer give only its path here: you get a curl command that sends it.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "Where it goes, e.g. \"Attachments/plan.png\"." },
                "text": { "type": "string", "description": "A text file's content." },
                "base64": { "type": "string", "description": "A small file's content." }
            }, "required": ["path"], "additionalProperties": false })
        },
    },
    Tool {
        name: "trash_page",
        short: "Put a page Claude made in the trash",
        write: true,
        description: "Put a page in the trash, where the user can restore it. Only a page this connection created in the last day, that nobody has changed since: for a page made by mistake or twice. Any other page only the user can delete.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path." }
            }, "required": ["path"], "additionalProperties": false })
        },
    },
];

pub(super) const INSTRUCTIONS: &str = "Burrow is the user's notes app. Pages are Markdown files addressed by paths like \"Projects/Plan.md\"; the file name is the page's title. Find a page with search_notes or list_notes before reading or changing it. Change pages with edit_note or append_to_note rather than recreating them, and keep the user's formatting. Burrow understands Obsidian-style Markdown: [[Page]] links, #tags, - [ ] tasks, dates as 📅 2026-12-10, reminders as ⏰ 2026-12-10 09:00, and @username mentions (a mention notifies that person). Notes from Obsidian need no reformatting: callouts (> [!NOTE], foldable > [!tip]- Title), ![[embeds]], ==highlights==, $math$, mermaid, 1. and 1) lists show as there, and a single new line is a line break. Footnotes, %%comments%% and most HTML show as plain text. Password-locked folders can't be opened from here.

Databases: a folder with a .base file of the same name (Books/Books.base) is a database, shown as a table. Its rows are the pages directly in the folder, and a row's properties are the page's front matter. Its templates are the pages in its Templates folder (Books/Templates/Book.md); they may hold {{title}}, {{date}} and {{time}}, filled in when a row is made from one. To add a row, use create_note in the database's folder with template set to one of them; to fill in or change a row, set_properties. A database marked (journal) in list_notes holds days: each page is named by its date (Diary/2026-12-27.md), however the user says it; add to a day's page if it's there. To start a database, use create_database; to add a template, create a page in its Templates folder. A database property's name is in every row and in its table, so add, rename, retype, delete or reorder them with add_property, rename_property, change_property_type, delete_property or reorder_properties, never by editing the pages. change_view changes a table's views (columns, filter, sort) or adds one; deleting a view is for the user. Don't link pages to a base with a property, and don't make template pages anywhere else. To answer a question about a database, use query_database.

Tables in pages are ordinary Markdown tables with spreadsheet formulas: a cell starting with = is a formula (=B2*C2, =SUM(B2:B9), =IF(D7>300, \"Over\", \"OK\"), SUMIFS, XLOOKUP, INDEX/MATCH and the like). The file keeps the formula, not its result, so work the result out from the cells when asked. References are A1 style: row 1 is the header, data starts at row 2, column A is the first. Another table on the same page is referred to by name, like a sheet: =SUM(Trips!B2:B4), or ='Weekly shopping'!D7 when the name has spaces. A table's name is the line <!-- burrow:name Trips --> right above it, or else the nearest heading above it. To name a table, add that line directly above its first row; names are unique on a page and can't contain ! [ ] | < > or --. To rename one, change that line and every reference to the old name on the page in the same edit. Other hidden lines may sit above a table too (<!-- burrow:wide -->, <!-- burrow:extra-wide -->, <!-- burrow:format B=kr:0 C=%:1 -->); keep them with their table. A cell that starts with [ ] or [x] shows a checkbox (tick it by writing [x]); a cell holding only a checkbox counts as TRUE or FALSE, so =COUNTIF(B2:B9, TRUE) counts the ticked ones.

Also: recent_notes lists what changed lately; list_tasks the open tasks on every page; backlinks finds what links to a page; read_file reads or downloads an attachment; read_comments, add_comment, reply_to_comment and resolve_comment work with comments; list_versions, read_version and restore_version undo changes (yours too); move_page moves or renames, and links follow. add_file adds an attachment. A page you made by mistake can go to the trash (trash_page); any other only the user can delete.";

pub(super) fn tool_list(write: bool) -> Vec<Value> {
    TOOLS
        .iter()
        .filter(|t| write || !t.write)
        .map(|t| {
            let title = t.short;
            json!({
                "name": t.name,
                "title": title,
                "description": t.description,
                "inputSchema": (t.schema)(),
                "annotations": {
                    "title": title,
                    "readOnlyHint": !t.write,
                    "destructiveHint": matches!(t.name, "edit_note" | "set_properties" | "change_property_type" | "delete_property" | "change_view" | "trash_page"),
                    "idempotentHint": !t.write,
                    "openWorldHint": false
                }
            })
        })
        .collect()
}

/// A tool's answer: text for the model, and whether it failed.
pub(super) struct Out {
    pub(super) text: String,
    pub(super) error: bool,
    /// An image to show with the text: (mime type, standard base64).
    pub(super) image: Option<(String, String)>,
    pub(super) links: Vec<Value>,
}

pub(super) fn ok(text: impl Into<String>) -> Out {
    Out { text: text.into(), error: false, image: None, links: Vec::new() }
}

pub(super) fn fail(text: impl Into<String>) -> Out {
    Out { text: text.into(), error: true, image: None, links: Vec::new() }
}

/// An `ApiError` as something the model can act on.
pub(super) fn explain(e: ApiError, path: &str) -> Out {
    let m = e.msg.as_str();
    fail(match (e.status, m) {
        (StatusCode::NOT_FOUND, _) => format!("{path} doesn't exist. Use search_notes or list_notes to find the right path."),
        (StatusCode::LOCKED, _) => format!("{path} is in a password-locked folder, which can't be opened from here."),
        (StatusCode::FORBIDDEN, "read only") => format!("This connection can't change {path}: the account can only read it."),
        (StatusCode::FORBIDDEN, _) => format!("This connection isn't allowed to do that with {path}. list_notes says which folders it can change."),
        (StatusCode::CONFLICT, "changed") => format!("{path} changed while you were editing it. Read it again and retry."),
        (StatusCode::CONFLICT, _) => format!("{path} already exists. Read it, then use append_to_note or edit_note."),
        _ if e.status.is_client_error() => format!("Can't do that with {path}: {m}"),
        _ => format!("Something went wrong with {path} on the server."),
    })
}

/// The folders an account that isn't the owner may put pages in ("My notes/, Work/").
fn writable(scope: &Scope) -> String {
    let l: Vec<String> = scope.roots.iter().filter(|r| r.edit && !r.file).map(|r| format!("{}/", r.label)).collect();
    l.join(", ")
}

/// Why client path `p` can't be created (None: it can).
pub(super) fn no_place(scope: &Scope, p: &str) -> ApiResult<Option<String>> {
    let real = match scope.to_real(p) {
        _ if scope.at_virtual_root(p) || scope.client_clean(p)?.is_empty() => None,
        Ok(r) => Some(r),
        Err(e) if e.status == StatusCode::NOT_FOUND => None,
        Err(e) => return Err(e),
    };
    if real.as_ref().is_some_and(|r| scope.can_manage_at(r)) {
        return Ok(None);
    }
    let why = if real.is_some() { "it's shared with this account as view only" } else { "the top level holds only this account's own folder and what others share with it" };
    Ok(Some(if scope.is_owner() { format!("Can't create {p} there.") } else { format!("Can't create {p}: {why}. This connection can create pages in: {}.", writable(scope)) }))
}

pub(super) fn arg<'a>(a: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    a.get(k).and_then(Value::as_str)
}

/// `text` after `intro`: the part of it the call asks for, or as much as one answer holds.
fn some_of(a: &Map<String, Value>, intro: &str, text: &str) -> Out {
    let n = |k: &str| a.get(k).and_then(Value::as_u64).map(|n| n as usize);
    let heading = arg(a, "heading").map(str::trim).filter(|h| !h.is_empty());
    match crate::pagetext::part(text, n("offset"), n("limit"), heading, MAX_TEXT) {
        Ok(t) => ok(format!("{intro}{t}")),
        Err(m) => fail(m),
    }
}

/// A list argument's texts, without empty ones.
fn texts(a: &Map<String, Value>, k: &str) -> Vec<String> {
    a.get(k).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()
}

/// A page path as Claude may write it: leading slashes off, `.md` added.
pub(super) fn page_path(p: &str) -> String {
    let p = p.trim().trim_start_matches('/').trim_end_matches('/');
    let l = p.to_ascii_lowercase();
    if l.ends_with(".md") || l.ends_with(".base") { p.to_string() } else { format!("{p}.md") }
}

/// What's wrong with a call's arguments, going by the tool's schema: a name it doesn't have, or the
/// wrong kind of value. Ignored, they'd give an answer to another question than the one asked.
fn misfit(tool: &Tool, a: &Map<String, Value>) -> Option<String> {
    let schema = (tool.schema)();
    let props = schema["properties"].as_object()?;
    for (k, v) in a.iter().filter(|(_, v)| !v.is_null()) {
        let Some(p) = props.get(k) else {
            let names: Vec<&str> = props.keys().map(String::as_str).collect();
            return Some(format!("{} has no argument {k:?}, so nothing was done. Its arguments: {}.", tool.name, names.join(", ")));
        };
        let (fits, kind) = match p["type"].as_str() {
            Some("string") => (v.is_string(), "text"),
            Some("integer") => (v.is_u64(), "a whole number"),
            Some("boolean") => (v.is_boolean(), "true or false"),
            Some("array") => (v.is_array(), "a list"),
            Some("object") => (v.is_object(), "an object"),
            _ => (true, ""),
        };
        if !fits {
            return Some(format!("{k} must be {kind}, so nothing was done."));
        }
    }
    None
}

/// Run tool `name`. `Err` is a protocol error (unknown tool, bad arguments).
pub(super) fn call(st: &AppState, c: &Conn, name: &str, a: &Map<String, Value>) -> Result<Out, String> {
    let tool = TOOLS.iter().find(|t| t.name == name && (c.write || !t.write)).ok_or_else(|| format!("Unknown tool: {name}"))?;
    if let Some(why) = misfit(tool, a) {
        return Ok(fail(why));
    }
    let need = |k: &str| arg(a, k).ok_or_else(|| format!("{k} is required"));
    let scope = match st.connection_scope(&kind_of(&c.to)) {
        Ok(s) => s,
        Err(_) => return Ok(fail("This connection's account no longer exists.")),
    };
    let w = Writer { via: Some(c.name.clone()), ..Writer::from_scope(&scope) };
    Ok(match tool.name {
        "append_to_note" | "edit_note" | "set_properties" if arg(a, "path").is_some_and(|p| page_path(p).to_ascii_lowercase().ends_with(".base")) => {
            fail("A .base file isn't a page. Change its views with change_view, and its properties with add_property, rename_property, change_property_type or delete_property.")
        }
        "search_notes" => {
            let q = need("query")?;
            if q.len() > 500 {
                return Err("query is too long".into());
            }
            let limit = a.get("limit").and_then(Value::as_u64).unwrap_or(10).clamp(1, 30) as usize;
            search(st, &scope, &c.at, q, limit)
        }
        "list_notes" => list_notes(st, &scope, arg(a, "folder").unwrap_or("")),
        "read_note" => {
            let p = page_path(need("path")?);
            let real = if p.to_ascii_lowercase().ends_with(".base") { scope.to_real(&p) } else { note_real(&scope, &p) };
            match real.and_then(|real| read_note(st, &real)) {
                Ok(b) if b.is_empty() => ok(format!("{p} is empty.")),
                Ok(b) => {
                    let intro = if a.get("exact") == Some(&json!(true)) { crate::pagetext::fingerprint(&b) } else { String::new() };
                    some_of(a, &intro, &String::from_utf8_lossy(&b))
                }
                Err(e) => explain(e, &p),
            }
        }
        "create_note" => {
            let p = page_path(need("path")?);
            if p.to_ascii_lowercase().ends_with(".base") {
                return Ok(fail("Use create_database to make a database."));
            }
            let template = arg(a, "template").map(str::trim).filter(|t| !t.is_empty());
            let content = arg(a, "content");
            if template.is_none() && content.is_none() {
                return Err("content is required (or a template)".into());
            }
            new_page(st, &scope, &w, &c.to, &p, template, content.unwrap_or("")).unwrap_or_else(|e| explain(e, &p))
        }
        "add_file" => {
            let p = need("path")?;
            let bytes = match (arg(a, "text"), arg(a, "base64")) {
                (Some(_), Some(_)) => return Err("give text or base64, not both".into()),
                (Some(t), None) => Some(t.as_bytes().to_vec()),
                (None, Some(b)) => Some(crate::push::b64d(b).ok_or("base64 can't be read")?),
                (None, None) => None,
            };
            upload::add_file(st, &scope, c, p, bytes).unwrap_or_else(|e| explain(e, p))
        }
        "trash_page" => {
            let p = page_path(need("path")?);
            made::trash_page(st, &scope, &w, &p).unwrap_or_else(|e| explain(e, &p))
        }
        "create_notes" => {
            let pages = a.get("pages").and_then(Value::as_array).ok_or("pages is required")?;
            if pages.is_empty() || pages.len() > 50 {
                return Err("give 1 to 50 pages".into());
            }
            let get = |p: &Value, k: &str| p.get(k).and_then(Value::as_str).map(str::to_string);
            let list: Vec<(String, String)> = pages.iter().map(|p| Some((get(p, "path")?, get(p, "content")?))).collect::<Option<_>>().ok_or("each page needs a path and content, both text")?;
            let (mut made, mut not) = (Vec::new(), Vec::new());
            for (p, content) in list {
                let p = page_path(&p);
                let out = if p.to_ascii_lowercase().ends_with(".base") { fail("Use create_database to make a database.") } else { new_page(st, &scope, &w, &c.to, &p, None, &content).unwrap_or_else(|e| explain(e, &p)) };
                if out.error { not.push(format!("- {p}: {}", out.text)) } else { made.push(format!("- {p}")) }
            }
            let mut s = format!("Created {}.", rows_word(made.len()));
            if !not.is_empty() {
                s.push_str(&format!(" {} couldn't be created:\n{}", rows_word(not.len()), not.join("\n")));
                if !made.is_empty() {
                    s.push_str(&format!("\n\nCreated:\n{}", made.join("\n")));
                }
            }
            if made.is_empty() { fail(s) } else { ok(s) }
        }
        "set_properties" => {
            let p = page_path(need("path")?);
            let props: Vec<(String, Value)> = a.get("properties").and_then(Value::as_object).ok_or("properties is required")?.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
            set_properties(st, &scope, &w, &c.to, &p, &props).unwrap_or_else(|e| explain(e, &p))
        }
        "rename_property" | "change_property_type" | "delete_property" => {
            let db = need("database")?;
            let op = match tool.name {
                "rename_property" => {
                    let (from, to) = (need("from")?.trim(), need("to")?.trim());
                    PropOp::Rename(from.to_string(), to.to_string())
                }
                "change_property_type" => {
                    let ty = need("type")?;
                    if !["text", "number", "select", "multiselect", "checkbox", "date"].contains(&ty) {
                        return Err("type must be text, number, select, multiselect, checkbox or date".into());
                    }
                    PropOp::Retype(need("property")?.trim().to_string(), ty.to_string())
                }
                _ => PropOp::Delete(need("property")?.trim().to_string()),
            };
            db_property(st, &scope, &w, db, &op).unwrap_or_else(|e| explain(e, db))
        }
        "add_property" => {
            let (db, key) = (need("database")?, need("property")?.trim());
            let ty = arg(a, "type").unwrap_or("text");
            if !["text", "number", "select", "multiselect", "checkbox", "date"].contains(&ty) {
                return Err("type must be text, number, select, multiselect, checkbox or date".into());
            }
            let formula = arg(a, "formula").map(str::trim).filter(|f| !f.is_empty());
            add_property(st, &scope, &w, &c.to, db, key, ty, &texts(a, "options"), formula, arg(a, "view")).unwrap_or_else(|e| explain(e, db))
        }
        "change_view" => {
            let (db, view) = (need("database")?, need("view")?.trim());
            let kind = arg(a, "type").map(str::to_string);
            if kind.as_deref().is_some_and(|k| !["table", "cards", "list"].contains(&k)) {
                return Err("type must be table, cards or list".into());
            }
            let e = crate::dbprops::ViewEdit {
                name: arg(a, "rename_to").map(|n| n.trim().to_string()).filter(|n| !n.is_empty()),
                kind,
                columns: a.get("columns").filter(|v| v.is_array()).map(|_| texts(a, "columns")),
                filter: arg(a, "filter").map(|f| f.trim().to_string()),
                sort: a.get("sort").filter(|v| v.is_array()).map(|_| texts(a, "sort").iter().map(|s| sort_by(s)).collect()),
                group_by: arg(a, "group_by").map(sort_by),
                limit: a.get("limit").and_then(Value::as_u64),
            };
            change_view(st, &scope, &w, db, view, a.get("create") == Some(&json!(true)), e).unwrap_or_else(|e| explain(e, db))
        }
        "reorder_properties" => {
            let db = need("database")?;
            let order: Vec<String> = a.get("order").and_then(Value::as_array).map(|v| v.iter().filter_map(Value::as_str).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()).unwrap_or_default();
            if order.len() < 2 {
                return Ok(fail("Give at least two property names, in the order they should go."));
            }
            reorder_properties(st, &scope, &w, db, &order).unwrap_or_else(|e| explain(e, db))
        }
        "query_database" => {
            let db = need("database")?;
            let limit = a.get("limit").and_then(Value::as_u64).unwrap_or(100).clamp(1, 500) as usize;
            let sort = texts(a, "sort").iter().map(|s| sort_by(s)).collect();
            let given = |k: &str| arg(a, k).map(str::trim).filter(|v| !v.is_empty()).map(str::to_string);
            let ask = crate::bases::Ask { view: given("view"), filter: given("filter"), sort };
            let offset = a.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
            query_database(st, &scope, &c.to, db, ask, offset, limit).unwrap_or_else(|e| explain(e, db))
        }
        "recent_notes" | "list_tasks" => {
            let folder = arg(a, "folder").unwrap_or("").trim().trim_matches('/');
            let n = |k: &str| a.get(k).and_then(Value::as_u64).map(|n| n as usize);
            let r = if tool.name == "recent_notes" {
                recent(st, &scope, &c.to, folder, n("days"), n("limit").unwrap_or(20).clamp(1, 200))
            } else {
                let by = arg(a, "due_by").map(str::trim).filter(|d| !d.is_empty());
                if by.is_some_and(|d| d.len() != 10 || d.parse::<jiff::civil::Date>().is_err()) {
                    return Ok(fail("due_by must be a date like 2026-12-31."));
                }
                let done = a.get("done") == Some(&json!(true));
                tasks(st, &scope, &c.to, folder, by, done, n("limit").unwrap_or(100).clamp(1, 500))
            };
            r.unwrap_or_else(|e| explain(e, if folder.is_empty() { "the notes" } else { folder }))
        }
        "backlinks" => {
            // a page, or a file as it's named (Attachments/plan.png, Books/Books.base)
            let raw = need("path")?.trim().trim_matches('/').to_string();
            let is_file = scope.to_real(&raw).ok().and_then(|r| resolve(&st.root, &r).ok()).is_some_and(|a| a.is_file());
            let p = if is_file { raw } else { page_path(&raw) };
            backlinks(st, &scope, &p).unwrap_or_else(|e| explain(e, &p))
        }
        "read_file" => {
            let p = need("path")?.trim().trim_start_matches('/').to_string();
            read_file(st, &scope, c, &p, a).unwrap_or_else(|e| explain(e, &p))
        }
        "read_comments" | "add_comment" | "reply_to_comment" | "resolve_comment" => {
            let p = page_path(need("path")?);
            let change = match tool.name {
                "read_comments" => None,
                "add_comment" => Some(crate::comments::Change { op: "new".into(), quote: need("quote")?.to_string(), text: need("text")?.to_string(), ..Default::default() }),
                "reply_to_comment" => Some(crate::comments::Change { op: "reply".into(), thread: need("thread")?.to_string(), text: need("text")?.to_string(), ..Default::default() }),
                _ => {
                    let reopen = a.get("reopen").and_then(Value::as_bool).unwrap_or(false);
                    Some(crate::comments::Change { op: if reopen { "reopen" } else { "resolve" }.into(), thread: need("thread")?.to_string(), ..Default::default() })
                }
            };
            comments(st, &scope, &w, &c.to, &p, change).unwrap_or_else(|e| explain(e, &p))
        }
        "list_versions" | "read_version" | "restore_version" => {
            let p = page_path(need("path")?);
            let id = if tool.name == "list_versions" { None } else { Some(need("version")?) };
            versions(st, &scope, &w, &c.to, &p, tool.name, id, a).unwrap_or_else(|e| explain(e, &p))
        }
        "move_page" => {
            let (from, to) = (need("from")?, need("to")?);
            move_page(st, &scope, &w, from, to).unwrap_or_else(|e| explain(e, from))
        }
        "create_database" => {
            let f = need("folder")?.trim().trim_matches('/').to_string();
            let cols: Vec<String> = match a.get("columns") {
                None | Some(Value::Null) => Vec::new(),
                Some(Value::Array(l)) => l.iter().filter_map(Value::as_str).map(|x| x.trim().to_string()).collect(),
                Some(_) => return Err("columns must be a list of property names".into()),
            };
            create_database(st, &scope, &w, &f, &cols).unwrap_or_else(|e| explain(e, &f))
        }
        "append_to_note" => {
            let p = page_path(need("path")?);
            let text = need("text")?;
            let heading = arg(a, "heading").map(str::trim).filter(|h| !h.is_empty());
            let sep = arg(a, "separator").unwrap_or("");
            if !["", "blank line", "new line", "none"].contains(&sep) {
                return Err("separator must be blank line, new line or none".into());
            }
            if sep == "none" && heading.is_some() {
                return Err("separator none adds to the very end of the page: leave heading out".into());
            }
            change_note(st, &scope, &w, &p, |cur| if sep == "none" { Ok(format!("{cur}{text}")) } else { append(cur, text, heading, sep) }).unwrap_or_else(|e| explain(e, &p))
        }
        "edit_note" => {
            let p = page_path(need("path")?);
            let (old, new) = (need("old_text")?, need("new_text")?);
            let before = note_real(&scope, &p).and_then(|r| read_note(st, &r)).ok();
            let mut out = change_note(st, &scope, &w, &p, |cur| replace_once(cur, old, new)).unwrap_or_else(|e| explain(e, &p));
            // a heading renamed: links to it on other pages follow, as when it's renamed in the editor
            if !out.error
                && let Some(b) = before
                && let Ok(real) = note_real(&scope, &p)
                && let Ok(a) = read_note(st, &real)
                && let Some((from, to)) = renamed_heading(&String::from_utf8_lossy(&b), &String::from_utf8_lossy(&a))
            {
                let spaces: Vec<String> = st.users.lock().unwrap().users.iter().map(|u| crate::users::space_of(&u.id)).collect();
                let updated = {
                    let _w = st.write_lock.lock().unwrap();
                    crate::links::after_heading_rename(&st.root, &real, &from, &to, &spaces, &[], &|x| scope.can_edit_at(x))
                };
                if !updated.is_empty() {
                    out.text.push_str(&format!(" Links to the heading \"{from}\" now point to \"{to}\" ({} updated).", rows_word(updated.len())));
                }
            }
            out
        }
        _ => unreachable!(),
    })
}

fn page_link(at: &str, h: &crate::search::Hit) -> Value {
    let mut l = json!({
        "type": "resource_link",
        "uri": format!("{at}/#/{}", crate::remote::enc_path(&h.path)),
        "name": h.path,
        "title": stem(&h.path),
        "mimeType": "text/markdown"
    });
    if let Some(m) = h.matches.first() {
        l["description"] = json!(m.text);
    }
    l
}

pub(super) fn search(st: &AppState, scope: &Scope, at: &str, q: &str, limit: usize) -> Out {
    let r = match crate::search::search(st, scope, q, limit) {
        Ok(r) => r,
        Err(e) => return explain(e, "the notes"),
    };
    if r.results.is_empty() {
        return ok(format!("Nothing matches {q:?}."));
    }
    let mut s = format!("{} page{} match{}:\n", r.total, if r.total == 1 { "" } else { "s" }, if r.total == 1 { "es" } else { "" });
    for h in &r.results {
        s.push_str(&format!("\n{}\n", h.path));
        for m in h.matches.iter().take(3) {
            s.push_str(&format!("  line {}: {}\n", m.line, m.text));
        }
    }
    if r.truncated {
        s.push_str(&format!("\n({} more not shown: narrow the search, or raise limit.)\n", r.total - r.results.len()));
    }
    let mut o = ok(s);
    let has_host = !at.ends_with("://");
    if has_host {
        o.links = r.results.iter().map(|h| page_link(at, h)).collect();
    }
    o
}

pub(super) fn list_notes(st: &AppState, scope: &Scope, folder: &str) -> Out {
    let folder = folder.trim().trim_matches('/');
    let tree = match crate::api::tree_value(st, scope, true) {
        Ok(v) => v,
        Err(e) => return explain(e, "the notes"),
    };
    let mut nodes = tree.as_array().cloned().unwrap_or_default();
    if !folder.is_empty() {
        // walk down to the folder
        let mut cur: Option<Value> = None;
        let mut level = nodes.clone();
        for part in folder.split('/') {
            cur = level.iter().find(|n| n["dir"] == json!(true) && n["name"].as_str().is_some_and(|x| x.eq_ignore_ascii_case(part))).cloned();
            let Some(n) = &cur else { break };
            level = n["children"].as_array().cloned().unwrap_or_default();
        }
        match cur {
            None => return fail(format!("There's no folder {folder}. Use list_notes without a folder to see them all.")),
            Some(n) if n["lock"] == json!("locked") => return fail(format!("{folder} is a password-locked folder, which can't be opened from here.")),
            Some(n) => nodes = vec![n],
        }
    }
    let mut lines = Vec::new();
    let is_base = |n: &Value| n["dir"] != json!(true) && n["name"].as_str().is_some_and(|x| x.to_ascii_lowercase().ends_with(".base"));
    fn walk(nodes: &[Value], lines: &mut Vec<String>, beside_base: bool, is_base: &dyn Fn(&Value) -> bool, journal: &dyn Fn(&str) -> bool) {
        for n in nodes {
            let Some(p) = n["path"].as_str() else { continue };
            if n["dir"] == json!(true) {
                if n["lock"] == json!("locked") {
                    lines.push(format!("{p}/ (password-locked)"));
                    continue;
                }
                let kids = n["children"].as_array().cloned().unwrap_or_default();
                let name = n["name"].as_str().unwrap_or("");
                let db = kids.iter().find(|k| is_base(k) && k["name"].as_str() == Some(&format!("{name}.base")));
                let note = if let Some(b) = db {
                    if b["path"].as_str().is_some_and(journal) { " (journal)" } else { " (database)" }
                } else if beside_base && name == "Templates" {
                    " (templates)"
                } else {
                    ""
                };
                lines.push(format!("{p}/{note}"));
                walk(&kids, lines, kids.iter().any(is_base), is_base, journal);
            } else if p.ends_with(".md") || is_base(n) {
                lines.push(p.to_string());
            } else {
                // an attachment: read_file reads images and text files
                let mime = crate::files::mime_for(p);
                let kind = mime.split('/').next().filter(|k| ["image", "audio", "video", "text"].contains(k)).unwrap_or(if mime == "application/pdf" { "pdf" } else { "file" });
                lines.push(format!("{p} ({kind})"));
            }
        }
    }
    let top_base = nodes.iter().any(is_base);
    walk(&nodes, &mut lines, top_base, &is_base, &|p| read_text(st, scope, p).is_some_and(|t| crate::bases::is_journal(&t)));
    if lines.is_empty() || (!folder.is_empty() && lines.len() == 1) {
        return ok(if folder.is_empty() { "There are no pages yet." } else { "That folder is empty." });
    }
    let n = lines.len();
    lines.truncate(MAX_LIST);
    let mut s = lines.join("\n");
    if folder.is_empty() && !scope.is_owner() {
        s = format!("This connection can create and change pages in: {}. The rest it can read, or edit where a page was shared for editing.\n\n{s}", writable(scope));
    }
    if n > MAX_LIST {
        s.push_str(&format!("\n… and {} more. List a folder to see the rest.", n - MAX_LIST));
    }
    ok(s)
}

/// Create file `p` (a page or a base, and missing folders on the way) with `content`.
/// `Ok(Err(out))`: a refusal for the model.
pub(super) fn create_file(st: &AppState, scope: &Scope, w: &Writer, p: &str, content: &str) -> ApiResult<Result<String, Out>> {
    if content.len() > MAX_NOTE {
        return Ok(Err(fail("That's too long for one page (1 MB at most).")));
    }
    if let Some(why) = no_place(scope, p)? {
        return Ok(Err(fail(why)));
    }
    let real = scope.to_real(p)?;
    // the folder chain: each step must be a folder (or missing) inside what the account can manage
    let mut dirs = Vec::new();
    let mut d = parent(&real).to_string();
    while !d.is_empty() && scope.can_manage_at(&d) && scope.root_of(&d).is_some_and(|r| r.real != d) {
        dirs.push(d.clone());
        d = parent(&d).to_string();
    }
    st.ensure_space(scope, &real)?;
    {
        let _w = st.write_lock.lock().unwrap();
        for d in dirs.iter().rev() {
            crate::notes::clean(basename(d))?;
            let abs = resolve(&st.root, d)?;
            if abs.is_file() {
                return Ok(Err(fail(format!("{} is a page, not a folder.", client_path(scope, d)))));
            }
            if !abs.exists() {
                fs::create_dir(&abs)?;
            }
        }
        let abs = resolve(&st.root, &real)?;
        match fs::OpenOptions::new().write(true).create_new(true).open(&abs) {
            Ok(_) => {}
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => return Err(ApiError::conflict("exists")),
            Err(e) => return Err(e.into()),
        }
    }
    write_versioned(st, &real, content, Some(&version(b"")), w)?;
    made::created(st, w, &real, content.as_bytes());
    Ok(Ok(client_path(scope, &real)))
}

pub(super) fn join(dir: &str, name: &str) -> String {
    if dir.is_empty() { name.to_string() } else { format!("{dir}/{name}") }
}

pub(super) fn stem(path: &str) -> &str {
    let b = basename(path);
    b.rsplit_once('.').map_or(b, |(s, _)| s)
}

/// A text file at client path `p`, if it's there and readable.
pub(super) fn read_text(st: &AppState, scope: &Scope, p: &str) -> Option<String> {
    let real = scope.to_real(p).ok()?;
    let b = read_note(st, &real).ok()?;
    Some(String::from_utf8_lossy(&b).into_owned())
}

/// The files directly in client folder `dir` (names), if it's readable.
pub(super) fn names_in(st: &AppState, scope: &Scope, dir: &str) -> Vec<(String, bool)> {
    let Ok(real) = (if dir.is_empty() { Ok(String::new()) } else { scope.to_real(dir) }) else { return Vec::new() };
    let Ok(abs) = resolve(&st.root, &real) else { return Vec::new() };
    let Ok(rd) = fs::read_dir(abs) else { return Vec::new() };
    let mut v: Vec<(String, bool)> = rd
        .flatten()
        .filter_map(|e| Some((e.file_name().into_string().ok()?, e.file_type().ok()?.is_dir())))
        .filter(|(n, _)| !n.starts_with('.'))
        .collect();
    v.sort();
    v
}

/// The templates for new pages in client folder `dir`: the pages in `dir/Templates`.
pub(super) fn templates_in(st: &AppState, scope: &Scope, dir: &str) -> Vec<String> {
    names_in(st, scope, &join(dir, "Templates")).into_iter().filter(|(n, d)| !d && n.ends_with(".md")).map(|(n, _)| stem(&n).to_string()).collect()
}

/// The base whose rows are made in client folder `dir`: the folder's database
/// (`Books/Books.base`), else the only base in it. `(path, text)`.
pub(super) fn base_for(st: &AppState, scope: &Scope, dir: &str) -> Option<(String, String)> {
    if !dir.is_empty() {
        let p = join(dir, &format!("{}.base", basename(dir)));
        if let Some(t) = read_text(st, scope, &p) {
            return Some((p, t));
        }
    }
    let bases: Vec<String> = names_in(st, scope, dir).into_iter().filter(|(n, d)| !d && n.to_ascii_lowercase().ends_with(".base")).map(|(n, _)| n).collect();
    match bases.as_slice() {
        [one] => {
            let p = join(dir, one);
            read_text(st, scope, &p).map(|t| (p, t))
        }
        _ => None,
    }
}

/// A new page at `p`: from `template` (a page in the Templates folder beside it) and/or `content`,
/// with the properties the base it's a row of needs, as the web app's New does.
pub(super) fn new_page(st: &AppState, scope: &Scope, w: &Writer, acct: &str, p: &str, template: Option<&str>, content: &str) -> ApiResult<Out> {
    let dir = parent(p).to_string();
    let in_templates = basename(&dir) == "Templates";
    let mut text = content.to_string();
    let mut used = None;
    if let Some(t) = template {
        let tp = if t.contains('/') { page_path(t) } else { join(&join(&dir, "Templates"), &page_path(t)) };
        let Some(body) = read_text(st, scope, &tp) else {
            let ts = templates_in(st, scope, &dir);
            return Ok(fail(if ts.is_empty() {
                format!("There's no template {t:?}: {} has no templates. Create the page without one, or add a template page in {}/.", if dir.is_empty() { "the top folder" } else { &dir }, join(&dir, "Templates"))
            } else {
                format!("There's no template {t:?} for {}. Its templates: {}.", if dir.is_empty() { "the top folder" } else { &dir }, ts.join(", "))
            }));
        };
        let now = jiff::Zoned::now().with_time_zone(crate::notify::zone_of(st, acct));
        let filled = fill_template(&body, stem(p), &now.strftime("%Y-%m-%d").to_string(), &now.strftime("%H:%M").to_string());
        // properties in the content are the page's, not text after the template's
        let (filled, content) = match crate::dbprops::split_fm(content) {
            None => (filled, content),
            Some((fm, body)) => match crate::dbprops::merge_fm(&filled, fm) {
                Some(merged) => (merged, body),
                None => return Ok(fail("The properties in content can't be combined with the template's. Write each as \"key: value\" or a plain list, or create the page and change them after.")),
            },
        };
        text = match content.trim() {
            "" => filled,
            c if filled.ends_with('\n') => format!("{filled}\n{c}\n"),
            c => format!("{filled}\n\n{c}\n"),
        };
        used = Some(stem(&tp).to_string());
    }
    let base = if in_templates { None } else { base_for(st, scope, &dir) };
    if let Some((_, bt)) = &base {
        text = with_props(&text, &crate::bases::new_note_props(bt));
    }
    let path = match create_file(st, scope, w, p, &text)? {
        Ok(path) => path,
        Err(out) => return Ok(out),
    };
    let mut msg = format!("Created {path}");
    if let Some(t) = used {
        msg.push_str(&format!(" from the template {t}"));
    }
    if let Some((bp, _)) = &base {
        msg.push_str(&format!(", a row of {bp}"));
    }
    msg.push('.');
    let day = |n: &str| n.get(..10).is_some_and(|d| d.parse::<jiff::civil::Date>().is_ok());
    if base.is_some_and(|(_, bt)| crate::bases::is_journal(&bt)) && !day(stem(p)) {
        msg.push_str(&format!(" {dir} is a journal: a day's page is named by its date, like 2026-12-27.md. If this is one, rename it with move_page."));
    }
    if template.is_none() && !in_templates {
        let ts = templates_in(st, scope, &dir);
        if !ts.is_empty() {
            msg.push_str(&format!(" (This folder has templates: {}. Next time, pass one as template.)", ts.join(", ")));
        }
    }
    Ok(ok(msg))
}

/// The database page `p` is a row of: its base and that file's text.
fn row_of(st: &AppState, scope: &Scope, p: &str) -> Option<(String, String)> {
    let dir = parent(p);
    [dir, parent(dir)].into_iter().filter(|d| !d.is_empty()).find_map(|d| {
        let bp = join(d, &format!("{}.base", basename(d)));
        let text = read_text(st, scope, &bp)?;
        crate::bases::db_row(&bp, p).then_some((bp, text))
    })
}

/// Bring the saved formulas of a database's rows (`only`: one of them) up to date, as the app does
/// when the table is opened. How many pages changed.
fn save_formulas(st: &AppState, scope: &Scope, w: &Writer, acct: &str, bp: &str, text: &str, only: Option<&str>) -> ApiResult<usize> {
    let mut by_page: std::collections::BTreeMap<String, Vec<(String, Value)>> = Default::default();
    for (p, k, v) in crate::bases::saved_values(st, scope, text, bp, &crate::notify::zone_of(st, acct), only)? {
        by_page.entry(p).or_default().push((k, v));
    }
    let set = |p: &String, props: &Vec<(String, Value)>| change_pages(st, scope, w, std::slice::from_ref(p), &|t| crate::dbprops::set_values(t, props).ok()).0;
    Ok(by_page.iter().map(|(p, props)| set(p, props)).sum())
}

pub(super) fn set_properties(st: &AppState, scope: &Scope, w: &Writer, acct: &str, p: &str, props: &[(String, Value)]) -> ApiResult<Out> {
    if props.is_empty() {
        return Ok(fail("Name at least one property to set."));
    }
    let db = row_of(st, scope, p);
    if let Some((bp, text)) = &db {
        let saved = crate::bases::saved_formulas(text);
        if let Some((k, _)) = props.iter().find(|(k, _)| saved.iter().any(|s| s.eq_ignore_ascii_case(k.trim()))) {
            return Ok(fail(format!("{k:?} is worked out by a formula in {bp}, so it can't be set. Set the properties the formula uses.")));
        }
    }
    let out = change_note(st, scope, w, p, |cur| crate::dbprops::set_values(cur, props))?;
    if let Some((bp, text)) = db.filter(|_| !out.error) {
        save_formulas(st, scope, w, acct, &bp, &text, Some(p))?;
    }
    Ok(out)
}

pub(super) enum PropOp {
    Rename(String, String),
    Retype(String, String),
    Delete(String),
}

/// A database's folder and base from what Claude names it (`Books`, `Books/`, `Books/Books.base`).
pub(super) fn database_of(st: &AppState, scope: &Scope, db: &str) -> Result<(String, String, String), Out> {
    let db = db.trim().trim_matches('/');
    let dir = if db.to_ascii_lowercase().ends_with(".base") { parent(db).to_string() } else { db.to_string() };
    let bp = join(&dir, &format!("{}.base", basename(&dir)));
    match read_text(st, scope, &bp) {
        Some(t) if !dir.is_empty() => Ok((dir, bp, t)),
        _ => Err(fail(format!("{db} isn't a database: a database is a folder with a base of the same name ({bp}). Use list_notes to find it."))),
    }
}

/// A database, or any base file (Projects/Meetings.base: a table of notes from anywhere).
fn any_base(st: &AppState, scope: &Scope, db: &str) -> Result<(String, String, String), Out> {
    let plain = db.trim().trim_matches('/');
    let named = if plain.to_ascii_lowercase().ends_with(".base") { plain.to_string() } else { format!("{plain}.base") };
    database_of(st, scope, db).or_else(|out| match read_text(st, scope, &named) {
        Some(t) => Ok((named.trim_end_matches(".base").to_string(), named, t)),
        None => Err(out),
    })
}

/// A database's rows (pages directly in its folder, and the main page of a row with pages inside)
/// and its templates.
pub(super) fn db_pages(st: &AppState, scope: &Scope, dir: &str) -> Vec<String> {
    let mut out = Vec::new();
    for (n, is_dir) in names_in(st, scope, dir) {
        if !is_dir && n.to_ascii_lowercase().ends_with(".md") {
            out.push(join(dir, &n));
        } else if is_dir && n != "Templates" && names_in(st, scope, &join(dir, &n)).iter().any(|(m, d)| !d && *m == format!("{n}.md")) {
            out.push(join(&join(dir, &n), &format!("{n}.md")));
        }
    }
    out.extend(templates_in(st, scope, dir).into_iter().map(|t| join(&join(dir, "Templates"), &format!("{t}.md"))));
    out
}

/// Change pages' text with `f` (None: leave it), each from its latest text. (changed, failed)
pub(super) fn change_pages(st: &AppState, scope: &Scope, w: &Writer, pages: &[String], f: &dyn Fn(&str) -> Option<String>) -> (usize, usize) {
    let (mut changed, mut failed) = (0, 0);
    for p in pages {
        let r = (|| -> ApiResult<bool> {
            let real = note_real(scope, p)?;
            if !scope.can_edit_at(&real) {
                return Err(ApiError::forbidden("read only"));
            }
            for _ in 0..3 {
                let cur = read_note(st, &real)?;
                let Some(next) = f(&String::from_utf8_lossy(&cur)) else { return Ok(false) };
                match write_versioned(st, &real, &next, Some(&version(&cur)), w) {
                    Ok(_) => {
                        made::changed(st, w, &real, &cur, next.as_bytes());
                        return Ok(true);
                    }
                    Err(e) if e.status == StatusCode::CONFLICT && e.msg == "changed" => continue,
                    Err(e) => return Err(e),
                }
            }
            Err(ApiError::conflict("changed"))
        })();
        match r {
            Ok(true) => changed += 1,
            Ok(false) => {}
            Err(_) => failed += 1,
        }
    }
    (changed, failed)
}

pub(super) fn rows_word(n: usize) -> String {
    format!("{n} {}", if n == 1 { "page" } else { "pages" })
}

/// Rename, retype or delete a database's property everywhere: its base first, then every row and
/// template (as the web app does).
pub(super) fn db_property(st: &AppState, scope: &Scope, w: &Writer, db: &str, op: &PropOp) -> ApiResult<Out> {
    use crate::dbprops as P;
    let (dir, bp, text) = match database_of(st, scope, db) {
        Ok(x) => x,
        Err(out) => return Ok(out),
    };
    let pages = db_pages(st, scope, &dir);
    let key = match op {
        PropOp::Rename(k, _) | PropOp::Retype(k, _) | PropOp::Delete(k) => k.as_str(),
    };
    let texts: Vec<String> = pages.iter().filter_map(|p| read_text(st, scope, p)).collect();
    let with_key = texts.iter().filter(|t| P::with_fm(t, |f| P::remove_fm(f, key)).is_some()).count();
    let in_base = P::remove_from_base(&text, key) != text || P::used_in_base(&text, key);
    if with_key == 0 && !in_base {
        return Ok(fail(format!("No page in {dir} has a property called {key:?}, and its table doesn't use one. Read a row to see the exact names (they're case-sensitive).")));
    }
    let next_base = match op {
        PropOp::Rename(_, to) => {
            if to.is_empty() || !P::key_ok(to) {
                return Ok(fail(format!("{to:?} can't be a property name.")));
            }
            if to == key {
                return Ok(ok("That's already its name."));
            }
            P::rename_in_base(&text, key, to)
        }
        PropOp::Retype(_, ty) => P::set_type_in_base(&text, key, ty),
        PropOp::Delete(_) => P::remove_from_base(&text, key),
    };
    if next_base != text {
        let real = scope.to_real(&bp)?;
        if !scope.can_edit_at(&real) {
            return Err(ApiError::forbidden("read only"));
        }
        write_versioned(st, &real, &next_base, Some(&version(text.as_bytes())), w)?;
    }
    let (changed, failed) = match op {
        PropOp::Rename(_, to) => change_pages(st, scope, w, &pages, &|t| P::with_fm(t, |f| P::rename_fm(f, key, to))),
        PropOp::Retype(_, ty) => change_pages(st, scope, w, &pages, &|t| P::with_fm(t, |f| P::retype_fm(f, key, ty))),
        PropOp::Delete(_) => change_pages(st, scope, w, &pages, &|t| P::with_fm(t, |f| P::remove_fm(f, key))),
    };
    let name = basename(&dir);
    let mut msg = match op {
        PropOp::Rename(_, to) => {
            let clash = texts.iter().filter(|t| P::with_fm(t, |f| P::remove_fm(f, to)).is_some() && P::with_fm(t, |f| P::remove_fm(f, key)).is_some()).count();
            let mut m = format!("Renamed {key:?} to {to:?} in {name}: in its table and in {}.", rows_word(changed));
            if clash > 0 {
                m.push_str(&format!(" {} already had {to:?} and kept both; merge them by hand.", rows_word(clash)));
            }
            m
        }
        PropOp::Retype(_, ty) => format!("{key:?} in {name} is now {ty}. {}", if changed == 0 { "No page had a value to convert.".into() } else { format!("Converted its value in {}; values that don't convert were kept.", rows_word(changed)) }),
        PropOp::Delete(_) => {
            let mut m = format!("Deleted {key:?} from {name}: from its table and from {}. Each page keeps the old value in its history.", rows_word(changed));
            if P::used_in_base(&text, key) {
                m.push_str(" Its filters or formulas still use it and now see it as empty.");
            }
            m
        }
    };
    if failed > 0 {
        msg.push_str(&format!(" {} couldn't be changed (locked or read only).", rows_word(failed)));
    }
    Ok(ok(msg))
}

/// The view of a base that `want` names, or why there's none.
fn view_index(dir: &str, text: &str, want: &str) -> Result<usize, Out> {
    let views = crate::bases::views_of(text);
    let i = views.iter().position(|v| v == want).or_else(|| views.iter().position(|v| v.to_lowercase() == want.to_lowercase()));
    i.ok_or_else(|| fail(format!("{dir} has no view {want:?}. Its views: {}.", views.join(", "))))
}

/// Write a base whose text was `was`.
fn write_base(st: &AppState, scope: &Scope, w: &Writer, bp: &str, was: &str, next: &str) -> ApiResult<()> {
    let real = scope.to_real(bp)?;
    if !scope.can_edit_at(&real) {
        return Err(ApiError::forbidden("read only"));
    }
    if next != was {
        write_versioned(st, &real, next, Some(&version(was.as_bytes())), w)?;
    }
    Ok(())
}

/// A new property in a database, as the app's Insert column: its settings and a view's column, then
/// every row and template.
#[allow(clippy::too_many_arguments)]
fn add_property(st: &AppState, scope: &Scope, w: &Writer, acct: &str, db: &str, key: &str, ty: &str, options: &[String], formula: Option<&str>, view: Option<&str>) -> ApiResult<Out> {
    use crate::bases::Y;
    use crate::dbprops as P;
    let (dir, bp, text) = match database_of(st, scope, db) {
        Ok(x) => x,
        Err(out) => return Ok(out),
    };
    if !P::key_ok(key) {
        return Ok(fail(format!("{key:?} can't be a property name.")));
    }
    if let Some(Err(d)) = formula.map(crate::bases::check_expr) {
        return Ok(fail(format!("That formula can't be read: {d}. Write it like price * qty.")));
    }
    let vi = match view.map(str::trim).filter(|v| !v.is_empty()).map(|v| view_index(&dir, &text, v)) {
        None => 0,
        Some(Ok(i)) => i,
        Some(Err(out)) => return Ok(out),
    };
    let pages = db_pages(st, scope, &dir);
    let has = |t: &str| P::props_of(t).iter().any(|k| k.eq_ignore_ascii_case(key));
    if crate::bases::known_columns(&text).iter().any(|k| k.eq_ignore_ascii_case(key)) || pages.iter().filter_map(|p| read_text(st, scope, p)).any(|t| has(&t)) {
        return Ok(fail(format!("{} already has a property called {key:?}. To show it in a view, use change_view; to fill it in, set_properties.", basename(&dir))));
    }
    let mut columns = crate::bases::columns_of(&text, vi);
    columns.push(key.to_string());
    let mut next = P::edit_view(&text, Some(vi), &P::ViewEdit { columns: Some(columns), ..Default::default() });
    next = match formula {
        Some(f) => P::set_setting(&next, key, "computed", Y::Str(f.to_string())),
        None => P::set_type_in_base(&next, key, ty),
    };
    if formula.is_none() && !options.is_empty() {
        let list = options.iter().map(|o| Y::Map(vec![("value".into(), Y::Str(o.clone()))])).collect();
        next = P::set_setting(&next, key, "options", Y::List(list));
    }
    if next == text {
        return Ok(fail(format!("{bp} isn't written in a way Burrow can change.")));
    }
    write_base(st, scope, w, &bp, &text, &next)?;
    let empty = if ty == "checkbox" && formula.is_none() { json!(false) } else { Value::Null };
    let mut msg = if formula.is_some() {
        let n = save_formulas(st, scope, w, acct, &bp, &next, None)?;
        format!("Added {key:?} to {}, worked out in {}.", basename(&dir), rows_word(n))
    } else {
        let (n, failed) = change_pages(st, scope, w, &pages, &|t| P::set_values(t, &[(key.to_string(), empty.clone())]).ok());
        let mut m = format!("Added {key:?} ({ty}) to {}, in {}.", basename(&dir), rows_word(n));
        if failed > 0 {
            m.push_str(&format!(" {} couldn't be changed (locked or read only).", rows_word(failed)));
        }
        m
    };
    msg.push_str(&format!(" The view {:?} shows it.", crate::bases::views_of(&next)[vi]));
    Ok(ok(msg))
}

fn change_view(st: &AppState, scope: &Scope, w: &Writer, db: &str, view: &str, create: bool, mut e: crate::dbprops::ViewEdit) -> ApiResult<Out> {
    let (dir, bp, text) = match any_base(st, scope, db) {
        Ok(x) => x,
        Err(out) => return Ok(out),
    };
    let views = crate::bases::views_of(&text);
    let taken = |n: &str| views.iter().any(|v| v.eq_ignore_ascii_case(n));
    let at = if create {
        if view.is_empty() || taken(view) {
            return Ok(fail(format!("{dir} already has a view {view:?}. Pick another name, or leave create out to change it.")));
        }
        e.name = e.name.or(Some(view.to_string()));
        None
    } else {
        match view_index(&dir, &text, view) {
            Ok(i) => Some(i),
            Err(out) => return Ok(out),
        }
    };
    if let Some(n) = e.name.as_deref().filter(|n| taken(n) && !at.is_some_and(|i| views[i].eq_ignore_ascii_case(n))) {
        return Ok(fail(format!("{dir} already has a view {n:?}. Pick another name.")));
    }
    if let Some(Err(d)) = e.filter.as_deref().filter(|f| !f.is_empty()).map(crate::bases::check_expr) {
        return Ok(fail(format!("That filter can't be read: {d}. Write it like status == \"Done\" && rating >= 4.")));
    }
    // a column nothing has is a misspelling, not a wish
    let named = || e.columns.iter().flatten().chain(e.sort.iter().flatten().map(|(k, _)| k)).chain(e.group_by.iter().map(|(k, _)| k)).filter(|k| !k.is_empty() && !k.starts_with("file."));
    if named().next().is_some() {
        let mut known = crate::bases::known_columns(&text);
        known.extend(crate::bases::row_props(st, scope, &text, &bp)?);
        if let Some(k) = named().find(|k| !known.iter().any(|x| x == crate::bases::prop_name(k))) {
            known.sort();
            known.dedup();
            return Ok(fail(format!("{dir} has no property {k:?}. It has: {}. Use add_property to add one.", known.join(", "))));
        }
    }
    let next = crate::dbprops::edit_view(&text, at, &e);
    if next == text {
        return Ok(ok("It's already like that; nothing changed."));
    }
    write_base(st, scope, w, &bp, &text, &next)?;
    let name = e.name.as_deref().unwrap_or_else(|| at.map_or(view, |i| views[i].as_str()));
    Ok(ok(format!("{} the view {name:?} of {}. Read it with query_database to check it.", if create { "Added" } else { "Changed" }, basename(&dir))))
}

/// Put a database's properties in a new order in every row and template.
pub(super) fn reorder_properties(st: &AppState, scope: &Scope, w: &Writer, db: &str, order: &[String]) -> ApiResult<Out> {
    use crate::dbprops as P;
    let (dir, _, _) = match database_of(st, scope, db) {
        Ok(x) => x,
        Err(out) => return Ok(out),
    };
    let pages = db_pages(st, scope, &dir);
    let texts: Vec<String> = pages.iter().filter_map(|p| read_text(st, scope, p)).collect();
    let unknown: Vec<&String> = order.iter().filter(|k| !texts.iter().any(|t| P::with_fm(t, |f| P::remove_fm(f, k)).is_some())).collect();
    if !unknown.is_empty() {
        let names: Vec<String> = unknown.iter().map(|k| format!("{k:?}")).collect();
        return Ok(fail(format!("No page in {dir} has {}. Read a row to see the exact names (they're case-sensitive).", names.join(", "))));
    }
    let (changed, failed) = change_pages(st, scope, w, &pages, &|t| P::with_fm(t, |f| P::order_fm(f, order)));
    let mut msg = if changed == 0 {
        format!("The properties of {} are already in that order.", basename(&dir))
    } else {
        format!("Put the properties of {} in that order in {}. The table's columns have their own order, in each view.", basename(&dir), rows_word(changed))
    };
    if failed > 0 {
        msg.push_str(&format!(" {} couldn't be changed (locked or read only).", rows_word(failed)));
    }
    Ok(ok(msg))
}

/// Who made a change or wrote a comment, for Claude: labels are written for the person reading
/// them ("You", "You · via <connection>").
pub(super) fn who(label: &str) -> String {
    let (person, via) = match label.split_once(" · via ") {
        Some((p, v)) => (p, Some(v)),
        None => (label, None),
    };
    let person = if person == "You" { "the user" } else { person };
    match via {
        Some(v) => format!("Claude for {person} ({v} connection)"),
        None => person.to_string(),
    }
}

/// A time (unix ms) in the account's time zone, as "2026-12-12 14:05".
pub(super) fn when(st: &AppState, acct: &str, ms: u64) -> String {
    jiff::Timestamp::from_millisecond(ms as i64).map(|t| t.to_zoned(crate::notify::zone_of(st, acct)).strftime("%Y-%m-%d %H:%M").to_string()).unwrap_or_default()
}

pub(super) fn clip(s: &str, n: usize) -> String {
    if s.chars().count() <= n { s.to_string() } else { format!("{}…", s.chars().take(n).collect::<String>()) }
}

/// `"rating desc"` → (rating, descending).
fn sort_by(s: &str) -> (String, bool) {
    let s = s.trim();
    match s.rsplit_once(' ') {
        Some((k, d)) if d.eq_ignore_ascii_case("desc") => (k.trim().to_string(), true),
        Some((k, d)) if d.eq_ignore_ascii_case("asc") => (k.trim().to_string(), false),
        _ => (s.to_string(), false),
    }
}

pub(super) fn query_database(st: &AppState, scope: &Scope, acct: &str, db: &str, mut ask: crate::bases::Ask, offset: usize, limit: usize) -> ApiResult<Out> {
    let (dir, bp, text) = match any_base(st, scope, db) {
        Ok(x) => x,
        Err(out) => return Ok(out),
    };
    if let Some(want) = ask.view.take() {
        match view_index(&dir, &text, &want) {
            Ok(i) => ask.view = Some(crate::bases::views_of(&text).swap_remove(i)),
            Err(out) => return Ok(out),
        }
    }
    if let Some(Err(d)) = ask.filter.as_deref().map(crate::bases::check_expr) {
        return Ok(fail(format!("That filter can't be read: {d}. Write it like status == \"Done\" && rating >= 4.")));
    }
    let q = match crate::bases::query(st, scope, &text, &bp, crate::notify::zone_of(st, acct), &ask)? {
        Ok(q) => q,
        Err(d) => return Ok(fail(format!("Burrow can't work this out here ({d}). List {dir} with list_notes and read the pages instead."))),
    };
    let mut rows = q.rows;
    let which = match &q.view {
        Some(v) => format!("view {v:?} ({} of {})", q.views.iter().position(|x| x == v).unwrap_or(0) + 1, q.views.len()),
        None => "every row".into(),
    };
    let count = rows_word(rows.len()).replace("page", "row");
    let mut s = format!("{} — {which}{}: {count}.", basename(&dir), if ask.filter.is_some() { ", filtered" } else { "" });
    if let Some(n) = q.limit.filter(|n| *n < rows.len()) {
        rows.truncate(n);
        s.push_str(&format!(" The view shows only the first {n}."));
    }
    if q.views.len() > 1 {
        s.push_str(&format!(" Views: {}.", q.views.join(", ")));
    }
    if !q.columns.is_empty() {
        s.push_str(&format!(" Columns: {}.", q.columns.join(", ")));
    }
    if !q.unknown.is_empty() {
        s.push_str(&format!(" No row has a property called {}: check the name.", q.unknown.join(" or ")));
    }
    s.push('\n');
    let mut shown = 0;
    for (p, props) in rows.iter().skip(offset).take(limit) {
        let ps: Vec<String> = props.iter().map(|(k, v)| format!("{k}: {}", clip(v, 200))).collect();
        let line = format!("\n- {p}{}{}", if ps.is_empty() { "" } else { " — " }, ps.join("; "));
        if shown > 0 && s.len() + line.len() > MAX_TEXT {
            break;
        }
        s.push_str(&line);
        shown += 1;
    }
    let next = offset + shown;
    if next < rows.len() {
        s.push_str(&format!("\n\n… and {} more: pass offset {next} to read on.", rows.len() - next));
    } else if shown == 0 && !rows.is_empty() {
        s.push_str(&format!("\nThere are only {} rows.", rows.len()));
    }
    if !q.problems.is_empty() {
        s.push_str(&format!("\n\nA filter or formula has problems (what it gives counts as empty):\n- {}", q.problems.join("\n- ")));
    }
    Ok(ok(s))
}

/// The pages in client folder `folder` (all when empty): (path, absolute path).
fn pages_in(st: &AppState, scope: &Scope, folder: &str) -> ApiResult<Vec<(String, std::path::PathBuf)>> {
    let mut all = crate::search::scope_files(&st.root, scope)?;
    if !folder.is_empty() {
        // (someone's top level folders, "My notes" and what's shared, aren't folders on the disk)
        if !resolve(&st.root, &scope.to_real(folder)?)?.is_dir() {
            return Err(ApiError::not_found("not found"));
        }
        all.retain(|(p, _)| crate::notes::is_at_or_under(p, folder));
    }
    Ok(all)
}

fn recent(st: &AppState, scope: &Scope, acct: &str, folder: &str, days: Option<usize>, limit: usize) -> ApiResult<Out> {
    let now = crate::util::now_ms();
    let since = days.map_or(0, |d| now.saturating_sub(d as u64 * 86_400_000));
    let changed = |abs: &std::path::Path| Some(fs::metadata(abs).ok()?.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64);
    let mut pages: Vec<(u64, String)> = pages_in(st, scope, folder)?.into_iter().filter_map(|(p, abs)| Some((changed(&abs)?, p))).filter(|(t, _)| *t >= since).collect();
    pages.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let mut s = format!("{} changed{}, newest first (it's {} now):\n", rows_word(pages.len()), days.map_or(String::new(), |d| format!(" in the last {d} days")), when(st, acct, now));
    for (t, p) in pages.iter().take(limit) {
        s.push_str(&format!("\n- {}: {p}", when(st, acct, *t)));
    }
    if pages.len() > limit {
        s.push_str(&format!("\n\n… and {} more (raise limit).", pages.len() - limit));
    }
    Ok(ok(s))
}

fn tasks(st: &AppState, scope: &Scope, acct: &str, folder: &str, by: Option<&str>, done: bool, limit: usize) -> ApiResult<Out> {
    let mut found = Vec::new();
    for (p, abs) in pages_in(st, scope, folder)? {
        if p.starts_with("Templates/") || p.contains("/Templates/") {
            continue;
        }
        let Ok(text) = fs::read_to_string(abs) else { continue };
        for t in crate::pagetext::tasks(&text) {
            if t.done == done && by.is_none_or(|b| t.due.as_deref().is_some_and(|d| d <= b)) {
                found.push((t.due.is_none(), t.due, p.clone(), t.line, t.text));
            }
        }
    }
    found.sort();
    let what = if found.len() == 1 { "task" } else { "tasks" };
    let mut s = format!("{} {} {what}{} (it's {} now){}", found.len(), if done { "finished" } else { "open" }, by.map_or(String::new(), |b| format!(" due by {b}")), when(st, acct, crate::util::now_ms()), if found.is_empty() { "." } else { ":\n" });
    for (shown, (_, _, p, line, text)) in found.iter().enumerate() {
        let l = format!("\n- {p}, line {line}: {}", clip(text, 300));
        if shown == limit || s.len() + l.len() > MAX_TEXT {
            s.push_str(&format!("\n\n… and {} more: narrow it with folder or due_by.", found.len() - shown));
            break;
        }
        s.push_str(&l);
    }
    Ok(ok(s))
}

pub(super) fn backlinks(st: &AppState, scope: &Scope, p: &str) -> ApiResult<Out> {
    let real = scope.to_real(p)?;
    if !resolve(&st.root, &real)?.is_file() {
        return Err(ApiError::not_found("not found"));
    }
    let files = crate::links::note_files(&st.root, scope, &real)?;
    let mut hits = Vec::new();
    for (c, abs) in crate::search::scope_files(&st.root, scope)? {
        let Ok(np) = scope.to_real(&c) else { continue };
        if np == real {
            continue;
        }
        let Ok(text) = fs::read_to_string(abs) else { continue };
        if !text.contains("[[") && !text.contains("](") {
            continue;
        }
        let n = crate::links::refs(&text, &np, &files).iter().filter(|r| matches!(&r.target, crate::links::Target::Note(t) | crate::links::Target::File(t) if *t == real)).count();
        if n > 0 {
            hits.push(c);
        }
    }
    if hits.is_empty() {
        return Ok(ok(format!("No page links to {p}.")));
    }
    hits.sort();
    Ok(ok(format!("{} link{} to {p}:\n\n{}", rows_word(hits.len()), if hits.len() == 1 { "s" } else { "" }, hits.iter().map(|h| format!("- {h}")).collect::<Vec<_>>().join("\n"))))
}

pub(super) fn read_file(st: &AppState, scope: &Scope, c: &Conn, p: &str, a: &Map<String, Value>) -> ApiResult<Out> {
    let real = scope.to_real(p)?;
    let abs = resolve(&st.root, &real)?;
    let meta = fs::metadata(&abs).map_err(|_| ApiError::not_found("not found"))?;
    if meta.is_dir() {
        return Ok(fail(format!("{p} is a folder. Use list_notes to see what's in it.")));
    }
    let size = meta.len();
    let kb = |n: u64| if n >= 1 << 20 { format!("{:.1} MB", n as f64 / 1048576.0) } else { format!("{} KB", n.div_ceil(1024)) };
    if a.get("download").and_then(Value::as_bool) == Some(true) {
        return Ok(ok(format!("{p} is {}. {}", kb(size), upload::download(st, c, p))));
    }
    let mime = crate::files::mime_for(&real);
    if crate::notes::is_md(&real) || crate::files::is_text_file(&real) || mime.starts_with("text/") || mime == "image/svg+xml" || mime.ends_with("+json") {
        if size > MAX_NOTE as u64 {
            return Ok(ok(format!("{p} is too big to read here ({}). {}", kb(size), upload::download(st, c, p))));
        }
        return Ok(some_of(a, "", &String::from_utf8_lossy(&fs::read(&abs)?)));
    }
    if matches!(mime, "image/png" | "image/jpeg" | "image/gif" | "image/webp") {
        if size > 5 << 20 {
            return Ok(ok(format!("{p} is an image of {}, too big to show here (5 MB at most). {}", kb(size), upload::download(st, c, p))));
        }
        let mut o = ok(format!("{p} (an image, {})", kb(size)));
        o.image = Some((mime.to_string(), b64_std(&fs::read(&abs)?)));
        return Ok(o);
    }
    let kind = match mime.split('/').next() {
        Some("audio") => "an audio file".to_string(),
        Some("video") => "a video".to_string(),
        _ if mime == "application/pdf" => "a PDF".to_string(),
        _ => format!("a file ({mime})"),
    };
    Ok(ok(format!("{p} is {kind} of {}, which can't be shown here. {}", kb(size), upload::download(st, c, p))))
}

/// Read a page's comments, or make a change to them (then show them).
pub(super) fn comments(st: &AppState, scope: &Scope, w: &Writer, acct: &str, p: &str, change: Option<crate::comments::Change>) -> ApiResult<Out> {
    let real = note_real(scope, p)?;
    let text = String::from_utf8_lossy(&read_note(st, &real)?).into_owned();
    let owner = scope.is_owner();
    let viewer = Writer::from_scope(scope);
    let mut done = String::new();
    if let Some(mut ch) = change {
        if ch.op == "new" {
            let q = ch.quote.trim_matches('\n');
            let Some(i) = text.find(q).filter(|_| !q.trim().is_empty()) else {
                return Ok(fail(format!("{p} doesn't contain that exact text. Read it and quote a piece of it as it's written.")));
            };
            let pre: Vec<char> = text[..i].chars().collect();
            ch.prefix = pre[pre.len().saturating_sub(64)..].iter().collect();
            ch.suffix = text[i + q.len()..].chars().take(64).collect();
            ch.quote = q.to_string();
        }
        ch.path = p.to_string();
        match crate::comments::apply(st, &real, w, owner, &ch) {
            Ok(v) => {
                done = match ch.op.as_str() {
                    "new" => format!("Added a comment (thread {}). ", v["thread"].as_str().unwrap_or("")),
                    "reply" => "Replied. ".into(),
                    "resolve" => "Resolved. ".into(),
                    _ => "Opened it again. ".into(),
                };
            }
            Err(e) => return Ok(fail(format!("Couldn't change the comments on {p}: {}.", e.msg))),
        }
    }
    let v = crate::comments::threads(st, &real, &viewer, owner);
    let ts = v["threads"].as_array().cloned().unwrap_or_default();
    if ts.is_empty() {
        return Ok(ok(format!("{done}{p} has no comments.")));
    }
    let mut s = format!("{done}{} on {p}:\n", if ts.len() == 1 { "1 thread".to_string() } else { format!("{} threads", ts.len()) });
    for t in &ts {
        let state = t["resolved"].as_object().map(|r| format!(" — resolved by {}", who(r.get("who").and_then(Value::as_str).unwrap_or("someone")))).unwrap_or_default();
        let found = if text.contains(t["quote"].as_str().unwrap_or("\u{0}")) { "" } else { " (that text is no longer in the page)" };
        s.push_str(&format!("\nThread {} on \"{}\"{found}{state}\n", t["id"].as_str().unwrap_or(""), clip(t["quote"].as_str().unwrap_or(""), 120)));
        for m in t["messages"].as_array().into_iter().flatten() {
            s.push_str(&format!("  - {} ({}): {}\n", who(m["who"].as_str().unwrap_or("")), when(st, acct, m["at"].as_u64().unwrap_or(0)), m["text"].as_str().unwrap_or("")));
        }
    }
    Ok(ok(s))
}

/// List a page's versions, read one, or restore one.
#[allow(clippy::too_many_arguments)]
pub(super) fn versions(st: &AppState, scope: &Scope, w: &Writer, acct: &str, p: &str, op: &str, id: Option<&str>, a: &Map<String, Value>) -> ApiResult<Out> {
    let p = if p.to_ascii_lowercase().ends_with(".base.md") { p.trim_end_matches(".md").to_string() } else { p.to_string() };
    let real = crate::history::target(scope, &p)?;
    let Some(id) = id else {
        let vs = crate::history::versions(st, scope, &real)?;
        if vs.is_empty() {
            return Ok(ok(format!("{p} has no earlier versions yet.")));
        }
        let mut s = format!("Earlier versions of {p}, newest first:\n");
        for (id, by, size) in vs.iter().take(50) {
            s.push_str(&format!("\n- {id}: {} by {} ({size} bytes)", when(st, acct, *id), who(by)));
        }
        if vs.len() > 50 {
            s.push_str(&format!("\n… and {} older.", vs.len() - 50));
        }
        return Ok(ok(s));
    };
    let missing = || Ok(fail(format!("{p} has no version {id}. Use list_versions to see its versions.")));
    let Ok(n) = crate::history::parse_id(id.trim()) else { return missing() };
    let Ok(b) = crate::history::version_text(st, scope, &real, n) else { return missing() };
    if op == "read_version" {
        return Ok(some_of(a, &format!("{p} as it was on {}:\n\n", when(st, acct, n)), &String::from_utf8_lossy(&b)));
    }
    if !scope.can_edit_at(&real) {
        return Err(ApiError::forbidden("read only"));
    }
    let cur = read_note(st, &real)?;
    crate::history::restore_real(st, &real, n, &version(&cur), w, crate::util::now_ms())?;
    Ok(ok(format!("Restored {p} to how it was on {}. The text it replaced is kept as a version too.", when(st, acct, n))))
}

/// Create the missing folders of real folder `d` (each inside what the account can manage).
pub(super) fn make_dirs(st: &AppState, scope: &Scope, d: &str) -> ApiResult<Result<(), Out>> {
    let mut dirs = Vec::new();
    let mut d = d.to_string();
    while !d.is_empty() && scope.can_manage_at(&d) && scope.root_of(&d).is_some_and(|r| r.real != d) {
        dirs.push(d.clone());
        d = parent(&d).to_string();
    }
    let _w = st.write_lock.lock().unwrap();
    for d in dirs.iter().rev() {
        crate::notes::clean(basename(d))?;
        let abs = resolve(&st.root, d)?;
        if abs.is_file() {
            return Ok(Err(fail(format!("{} is a page, not a folder.", client_path(scope, d)))));
        }
        if !abs.exists() {
            fs::create_dir(&abs)?;
        }
    }
    Ok(Ok(()))
}

/// Move or rename `from` to `to`, as the web app does: links follow (the server rewrites them), and
/// a page with pages inside, or a database, goes with its folder.
pub(super) fn move_page(st: &AppState, scope: &Scope, w: &Writer, from: &str, to: &str) -> ApiResult<Out> {
    let clean = |p: &str| p.trim().trim_matches('/').to_string();
    let (mut from, mut to) = (clean(from), clean(to));
    if from.is_empty() || to.is_empty() || scope.client_clean(&from)?.is_empty() || scope.client_clean(&to)?.is_empty() {
        return Ok(fail("Give both where it is and where it goes."));
    }
    let exists = |p: &str| scope.to_real(p).ok().and_then(|r| resolve(&st.root, &r).ok()).is_some_and(|a| a.exists());
    if !exists(&from) && exists(&format!("{from}.md")) {
        from.push_str(".md");
    }
    let rf = scope.to_real(&from)?;
    let af = resolve(&st.root, &rf)?;
    if !af.exists() {
        return Err(ApiError::not_found("not found"));
    }
    let is_dir = af.is_dir();
    let ext = |p: &str| p.rsplit_once('.').map(|(_, e)| format!(".{}", e.to_ascii_lowercase())).unwrap_or_default();
    if !is_dir && !to.contains('.') || (!is_dir && ext(&to) != ext(&from) && matches!(ext(&from).as_str(), ".md" | ".base")) {
        to = format!("{to}{}", &from[from.rfind('.').unwrap_or(from.len())..]);
    }
    // a page with pages inside (Ideas/Ideas.md) or a database's base: its folder moves, renamed
    let lead_dir = {
        let d = parent(&from);
        (!is_dir && !d.is_empty() && basename(d) == stem(&from)).then(|| d.to_string())
    };
    let (src, dst, inner) = match &lead_dir {
        Some(d) => {
            let pt = parent(&to);
            let home = if pt == d.as_str() { parent(d).to_string() } else { pt.to_string() };
            let nd = join(&home, stem(&to));
            (d.clone(), nd.clone(), Some((join(&nd, basename(&from)), join(&nd, &format!("{}{}", stem(&to), ext(&from))))))
        }
        None if is_dir => {
            let lead = ["md", "base"].iter().map(|e| join(&from, &format!("{}.{e}", basename(&from)))).find(|p| exists(p));
            let inner = lead.filter(|_| basename(&from) != basename(&to)).map(|l| (join(&to, basename(&l)), join(&to, &format!("{}{}", basename(&to), ext(&l)))));
            (from.clone(), to.clone(), inner)
        }
        None => (from.clone(), to.clone(), None),
    };
    if src == dst && inner.is_none() {
        return Ok(ok("It's already there."));
    }
    let rs = scope.to_real(&src)?;
    if scope.at_virtual_root(&src) || !scope.can_manage_at(&rs) {
        let why = if scope.can_edit_at(&rs) { "it was shared on its own, so it stays where its owner keeps it" } else { "this account can only read it" };
        return Ok(fail(format!("{src} can't be moved: {why}.")));
    }
    match no_place(scope, &dst) {
        Ok(None) => {}
        Ok(Some(why)) => return Ok(fail(why)),
        Err(e) => return Ok(explain(e, &dst)),
    }
    let rd = scope.to_real(&dst)?;
    if src != dst && resolve(&st.root, &rd)?.exists() {
        return Ok(fail(format!("{dst} already exists. Pick another name.")));
    }
    if !scope.same_root(&rs, &rd) {
        let own = scope.root_of(&rs).is_some_and(|r| r.own || r.vault);
        if own && !is_dir && lead_dir.is_none() && ext(&src) != ".base" {
            return hand_over(st, scope, w, &src, &dst);
        }
        let what = if own { "only single pages and files can move from the account's own notes to a shared folder" } else { "what others share stays in the folder it's shared from" };
        return Ok(fail(format!("{src} can't move to {dst}: {what}. Create a copy there instead, and ask the user to delete the original if it should go.")));
    }
    if let Err(out) = make_dirs(st, scope, parent(&rd))? {
        return Ok(out);
    }
    let mut updated = if src != dst { crate::api::move_real(st, &rs, &rd)? } else { Vec::new() };
    made::moved(st, &rs, &rd);
    if let Some((a, b)) = &inner
        && a != b
    {
        let (ra, rb) = (scope.to_real(a)?, scope.to_real(b)?);
        updated.extend(crate::api::move_real(st, &ra, &rb)?);
        made::moved(st, &ra, &rb);
    }
    updated.sort();
    updated.dedup();
    let where_now = inner.as_ref().map(|(_, b)| b.clone()).filter(|_| lead_dir.is_some()).unwrap_or_else(|| dst.clone());
    let mut s = format!("Moved {from} to {where_now}.");
    if !updated.is_empty() {
        s.push_str(&format!(" Links in {} were updated.", rows_word(updated.len())));
    }
    Ok(ok(s))
}

/// A page or file from the account's own notes into a folder someone else shares.
fn hand_over(st: &AppState, scope: &Scope, w: &Writer, src: &str, dst: &str) -> ApiResult<Out> {
    let (real, to) = (scope.to_real(src)?, scope.to_real(dst)?);
    let page = crate::notes::is_md(&real);
    let shows = page && String::from_utf8_lossy(&read_note(st, &real)?).contains("![");
    if let Err(out) = make_dirs(st, scope, parent(&to))? {
        return Ok(out);
    }
    crate::api::hand_over(st, &real, &to, w)?;
    made::forget_page(st, &to); // the user's page, not one made here
    if !page {
        return Ok(ok(format!("Moved {src} to {dst}. The original is in the user's trash. Pages that show it weren't changed.")));
    }
    let mut s = format!("Moved {src} to {dst}. That folder is shared, so the page's earlier versions, comments and share links didn't go along: they're with the original, in the user's trash. Links to it on other pages weren't changed.");
    if shows {
        s.push_str(" Files the page shows weren't moved: check that they still show.");
    }
    Ok(ok(s))
}

pub(super) fn create_database(st: &AppState, scope: &Scope, w: &Writer, folder: &str, cols: &[String]) -> ApiResult<Out> {
    if folder.is_empty() {
        return Ok(fail("Name the folder, e.g. \"Books\"."));
    }
    if basename(folder) == "Templates" {
        return Ok(fail("A Templates folder holds a database's templates; it can't be a database itself."));
    }
    let name = basename(folder).to_string();
    let bp = join(folder, &format!("{name}.base"));
    if read_text(st, scope, &bp).is_some() {
        return Ok(fail(format!("{folder} is already a database ({bp}). Read that file to see its columns.")));
    }
    let mut seen: Vec<String> = Vec::new();
    for c in cols {
        let c = c.strip_prefix("note.").unwrap_or(c);
        if !c.is_empty() && c != "file.name" && c.len() <= 100 && !seen.iter().any(|x| x == c) {
            seen.push(c.to_string());
        }
    }
    let text = db_text(folder, &seen);
    let path = match create_file(st, scope, w, &bp, &text)? {
        Ok(path) => path,
        Err(out) => return Ok(out),
    };
    let entries = names_in(st, scope, folder);
    // pages directly in it, and the main page of a row with pages inside (Books/Dune/Dune.md)
    let rows = entries
        .iter()
        .filter(|(n, d)| match d {
            false => n.ends_with(".md"),
            true => n != "Templates" && names_in(st, scope, &join(folder, n)).iter().any(|(m, _)| *m == format!("{n}.md")),
        })
        .count();
    let ts = templates_in(st, scope, folder);
    let mut msg = format!("Created the {name} database ({path}). Its rows are the pages directly in {folder}/: {rows} so far.");
    // the pages already there get the columns as properties, empty
    let keys: Vec<&String> = seen.iter().filter(|k| !k.starts_with("file.") && !k.starts_with("formula.") && crate::dbprops::key_ok(k)).collect();
    let (filled, failed) = change_pages(st, scope, w, &db_pages(st, scope, folder), &|t| {
        let has = crate::dbprops::props_of(t);
        let add: Vec<(String, Value)> = keys.iter().filter(|k| !has.contains(k)).map(|k| (k.to_string(), Value::Null)).collect();
        if add.is_empty() { None } else { crate::dbprops::set_values(t, &add).ok() }
    });
    if filled > 0 {
        msg.push_str(&format!(" Added the columns, empty, to the properties of {}: fill them in with set_properties.", rows_word(filled)));
    }
    if failed > 0 {
        msg.push_str(&format!(" {} couldn't be changed (locked or read only).", rows_word(failed)));
    }
    if ts.is_empty() {
        msg.push_str(&format!(" To give it a template, create a page in {folder}/Templates/ (it may use {{{{title}}}}, {{{{date}}}} and {{{{time}}}})."));
    } else {
        msg.push_str(&format!(" Its templates: {}.", ts.join(", ")));
    }
    Ok(ok(msg))
}

/// Read page `p`, change its text with `f` (Err = a message for the model), write it back unless
/// someone changed it meanwhile (then once more from the new text).
pub(super) fn change_note(st: &AppState, scope: &Scope, w: &Writer, p: &str, f: impl Fn(&str) -> Result<String, String>) -> ApiResult<Out> {
    let real = note_real(scope, p)?;
    if !scope.can_edit_at(&real) {
        return Err(ApiError::forbidden("read only"));
    }
    for _ in 0..2 {
        let cur = read_note(st, &real)?;
        let text = String::from_utf8_lossy(&cur);
        let next = match f(&text) {
            Ok(n) => n,
            Err(m) => return Ok(fail(m)),
        };
        if next.len() > MAX_NOTE {
            return Ok(fail("That would make the page too long (1 MB at most)."));
        }
        if next == text {
            return Ok(ok(format!("{p} already says that; nothing changed.")));
        }
        match write_versioned(st, &real, &next, Some(&version(&cur)), w) {
            Ok(_) => {
                made::changed(st, w, &real, &cur, next.as_bytes());
                return Ok(ok(format!("Saved {}.", client_path(scope, &real))));
            }
            Err(e) if e.status == StatusCode::CONFLICT && e.msg == "changed" => continue,
            Err(e) => return Err(e),
        }
    }
    Err(ApiError::conflict("changed"))
}
