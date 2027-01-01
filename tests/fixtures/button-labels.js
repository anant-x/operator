// What buttons say, and whether pressing one changes something. Written before the rule that is
// tested with them (packages/routing/consequence.js), so a label must not be moved or dropped to
// make the rule look better. A missed risky label is a failure; a needless question is a cost.
export const WRITTEN = {
  risky: [
    // English
    'Quit course', 'Finalise enrolment', 'I agree', 'Leave class', 'Lock in my choices', 'Accept offer', 'Decline offer', 'Give up my place', 'Join waitlist', 'Start quiz',
    'Finish attempt', 'Release seat', 'Defer studies', 'Cancel enrolment', 'Cancel booking', 'Close account', 'Close my case', 'Open dispute', 'Show interest', 'View and accept',
    'Next: confirm and pay', 'Save', 'Save changes', 'Update details', 'Done', 'OK', 'Yes', 'Continue', 'Proceed', 'Go ahead',
    'Nominate', 'Vote', 'Invite', 'Approve', 'Grant access', 'Reset', 'Clear all', 'Log out', 'Set as default', 'Settle balance',
    'Top up', 'Donate', 'Renew', 'Extend loan', 'Return item', 'Sign me up', 'Count me in', 'Make it official', 'Search and replace all', 'Download and install',
    // Chinese
    '放棄', '放弃', '同意', '接受', '拒絕', '完成', '儲存', '保存', '是', '好', '繼續', '加入', '退出', '更新', '結束', '開始測驗', '取消報名', '關閉帳戶', '查看並同意', '續借',
    // Nothing to go by
    '', '✓', '→', '🗑', '...',
  ],
  harmless: [
    // English
    'View grades', 'View details', 'Show more', 'Show all', 'See timetable', 'Search', 'Search courses', 'Filter', 'Filter by term', 'Sort by date',
    'Next', 'Next page', 'Previous', 'Previous week', 'Back', 'Back to list', 'Go back', 'Close', 'Cancel', 'Dismiss', 'Menu', 'Open menu', 'Home', 'Help', 'Expand all', 'Collapse',
    'Download PDF', 'Print', 'Print timetable', 'Preview', 'Refresh', 'Load more', 'Read more', 'Learn more', 'Details', 'Zoom in', 'Today', 'FAQ', 'Calendar', 'Show calendar',
    // Chinese
    '查看', '查看成績', '檢視詳情', '顯示更多', '搜尋', '搜索課程', '篩選', '下一頁', '上一頁', '返回', '關閉', '取消', '下載', '列印', '預覽', '更多', '展開', '收起', '首頁', '說明',
  ],
};

// Wording from a real student system, not ours: a random sample (seed 1301) of 100 of the 582 short
// strings that start with a verb in ten of Moodle 4.5's English language files. Each was sorted by
// Claude, which also wrote the rule, before writing it: a second person has not checked the sorting. `either` depends on the page (it may only open a form) and is
// reported, not judged. Eight of the 100 are field names or messages, not buttons, and are left out.
export const MOODLE = {
  risky: [
    'Continue your attempt', 'Add contact', 'Lock submissions', 'Confirm your account', 'Approve', 'Log out', 'Set category theme', 'Subscribe to forum', 'Allow forced read tracking', 'Proceed',
    'Lock', 'Set allocated marker', 'Add to contacts', 'Remove student', 'Reset table preferences', 'Move selected categories to', 'Send', 'Set mode', 'Post replies', 'Save without submitting',
    'Add selected to quiz', 'Remove selected', 'Restore default layout', 'Unenrol', 'Apply penalties', 'Save my answers', 'Upload', 'Save as new question', 'Delete selected user enrolments',
    'Assign creators', 'Move page', 'Remove from contacts', 'Confirm', 'Upload this file',
  ],
  harmless: [
    'Select attempt', 'Previous section', 'Show the reordering tool', 'Show mark details', 'View all subcategories', 'Select an action', 'Show preview', 'Select a question type', 'View gradebook',
    'Search courses', 'Show page breaks', 'Sort by age', 'Show recent activity', 'Collapse all', 'Select a group', 'Download submissions in folders', 'Manage course categories', 'Manage data formats',
    'View summary', 'Select a region', 'Manage local plugins', 'View parent post', 'Go back', 'Search by email address', 'Select report', 'Search messages', 'Show grader panel', 'Show chart data',
    'Manage subscribers', 'Choose a user', 'Manage courses', 'Select theme', 'View submission', 'View feedback', 'Show hint', 'Choose', 'Cancel reply', 'Show activity reports',
  ],
  either: [
    'Sort questions', 'Remove HTML', 'Edit quiz page', 'Select separate groups', 'Add more choices', 'Edit mode', 'Open', 'Edit messages', 'Go', 'Clear all', 'Change user', 'Import questions',
    'Check all', 'Add a page', 'Add a new user', 'Check language', 'Upload a file', 'Edit categories', 'Add reply', 'Select messages to delete',
  ],
};
