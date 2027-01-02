// What buttons say on real sites, drawn after a rule was written, to see how it does on labels it was
// not written for: short strings that start with a verb in the English language files of Moodle 4.5,
// Discourse, Mastodon and Nextcloud (2 January 2027; 2640 in all), picked at random. Claude sorted
// them, before scoring them, and also wrote the rule: nobody else has checked the sorting. Settings,
// headings and messages among them are left out. `either` may only open a form.
//
// FIRST showed what the rule of that day still asked about, and the rule was extended after it.
// SECOND was drawn after that (seven of its harmless labels had been seen by then, in a list of what
// the rule lets through) and nothing was added to the rule to fit it: it is the one to quote.
export const FIRST = {
  risky: [
    'Make public', 'Allow another attempt', 'Hide from all users', 'Move right', 'Delete at the request of the author', 'Remove course creator', 'Subscribe everyone to this forum',
    'Revert to draft', 'Enable', 'Mark unread', 'Delete a block', 'Apply grades and feedback to entire group', 'Save and continue', 'Update this course', 'Pin this discussion',
    'Grant attempts', 'Reset course', 'Purge all caches', 'Save and close', 'Remove selected group', 'Duplicate scale', 'Update profile', 'Add to quiz', 'Restore this course now!',
    'Make copy', 'Pin Topic Globally', 'Import', 'Move to existing topic', 'Save Order', 'Update site setting translations', 'Mark all unread bookmark reminders as read', 'Register',
    'Close composer and discard draft', 'Submit', 'Mute account', 'Delete column', 'Update default', 'Confirm removal', 'Delete row', 'Go offline (hide presence)', 'Remove this', 'Apply',
    'Retry decline', 'Create placeholder', 'Make Personal Message', 'Add to a reply', 'Delete Post', 'Clear Reminders', 'Save access', 'Remove personal data', 'Pin topic', 'Delete User',
    'Mark this badge as favorite', 'Reset bump dates', 'Confirm new email address',
  ],
  harmless: [
    'Find this comment in context', 'View full', 'Select an option', 'Select device', 'View a different attempt', 'Toggle the following dropdown', 'Show popover window', 'Show hidden items',
    'Go to first missing string', 'View report as', 'Manage private files', 'Go to calendar', 'Choose a question type to add', 'View discussion', 'View workshop', 'Search logs',
    'Continue editing', 'Select a timeframe', 'Print topic', 'Switch to Markdown editor', 'Skip forward', 'Resume draft', 'Close video', 'See all', 'Show image', 'Enter manually',
    'Toggle bulk select', 'Show everything', 'Toggle preview', 'Search for emoji', 'Close topic tree minimap', 'Manage Two-Factor Authentication', 'Previous (Left arrow key)', 'Expand video',
    'Open keyboard help', 'View all pinned posts', 'Expand composer', 'Load more embedded replies', 'Expand', 'Expand design wizard',
  ],
  either: [
    'Move to', 'Edit quiz', 'Update component', 'Validate HTML', 'Add criteria', 'Add teacher', 'Change theme', 'Import questions from file', 'Add criterion', 'Edit user accounts',
    'Skip to create new account', 'Edit a lesson activity', 'Edit this activity', 'Test outgoing mail configuration', 'Export as', 'Add new group', 'Add a new assignment',
    'Add a content page', 'Reply as new group message', 'Reply to thread', 'Insert GIF', 'Add another host…', 'Edit Badges', 'Upload your picture', 'Add note', 'Create message', 'Add color',
    'Edit site text', 'Report account', 'Add image description', 'Clear input', 'Edit custom section', 'Update Email Address', 'Create palette', 'Create Shared Draft',
    'Share your new collection!', 'Share on Mastodon', 'Add custom section', 'Edit Physical Security Key', 'Edit the post', 'Sign in to continue', 'Edit flag', 'Share post',
    'Filter this post', 'Add row', 'Invite members', 'Set up two-factor authentication',
  ],
};

export const SECOND = {
  risky: [
    'Delete Topic', 'Grant moderation', 'Make topic unlisted', 'Revert the submission to draft', 'Delete all indexed contents', 'Update MCP access rule', 'Close topics', 'Clear settings',
    'Finish managing subscriptions', 'Continue without this password', 'Create Invite Link', 'Send test email', 'Delete draft and start a new post', 'Register site with Discourse ID',
    'Unenrol user from course', 'Unlock Post', 'Hide post', 'Save this as a new question', 'Delete all posts', 'Create MCP OAuth client', 'Move column left', 'Unlock account',
    'Remove Banner Topic', 'Delete My Account', 'Review and release grades', 'Create bot', 'Hide Post', 'Confirm with passkey', 'Reset bounce score back to 0', 'Start a new preview',
    'Log Out', 'Mark as sensitive', 'Upload a backup to this instance', 'Make activity available', 'Enrol', 'Create random questions', 'Stop impersonating', 'Create new subcategory',
    'Unsubscribe from all forums', 'Save tag', 'Reply', 'Save Changes', 'Update Notifications', 'Save name and description of the tag',
  ],
  harmless: [
    'Manage translations', 'Show more for all', 'View all posts', 'View Profile', 'Sort by first name', 'Skip to last reply', 'Continue to editor', 'Show full content', 'Filter by subject…',
    'View choice activity', 'Show all questions on one page', 'Close preview', 'Search KLIPY', 'Show in column', 'Download all submissions', 'Skip backward', 'View full topic',
    'Show the raw email', 'Show hidden', 'Copy link to profile', 'Show page information', 'Hide advanced settings', 'Find', 'Sort by high grade descending', 'Search people', 'Show these logs',
    'Manage installed modules and their settings', 'Show source', 'Copy code to clipboard', 'Filter by post author', 'Collapse profile details', 'Manage blocks', 'Show all courses',
    'Show the html part of the email', 'Select a course or site', 'Hide video', 'Manage badges', 'Open user menu', 'Open in advanced web interface', 'Manage a lesson activity',
    'Toggle search input',
  ],
  either: [
    'Import category', 'Pin Topic…', 'Export calendar', 'Edit Post', 'Add OAuth client', 'Add new pages after selected questions', 'Edit your sidebar tags', 'Open the quiz', 'Invite by link',
    'Export settings', 'Create a personal message', 'Create new', 'Log in with a code', 'Change Owner', 'Restore course', 'Add an activity or resource', 'Add tags',
    'Assign another outcome to this course', 'Add user field', 'Remove blur', 'Select default', 'Import settings', 'Sort courses', 'Change Official Notice…', 'Edit User Field', 'Add client',
    'Add Admin User', 'Change thumbnail', 'Edit Shared Draft', 'Add method', 'Add a new page', 'Copy API key', 'Invite new members', 'Edit original post', 'Edit profile',
    'Edit assessment form', 'Add host', 'Share an intro post', 'Add competency', 'Add to Apple Calendar', 'Add content warning…', 'Add a new scale', 'Select', 'Edit quiz questions',
    'Toggle peek mode',
  ],
};
