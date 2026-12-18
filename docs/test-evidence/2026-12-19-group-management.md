# Group management UX — 2026-12-19

## Source and scope

- Branch: `feat/group-management-ux`, based on refreshed `origin/main` at `41127f3`.
- Source: uncommitted working tree; file hashes are in the [source manifest](2026-12-19-group-management-source.json). No commit, push or staging deployment performed.
- Redesign only the group panel: DISCUSSION list/create, member search, ACTIVITY edit/preview/start, inline validation and exceptional-state recovery. Labels shortened at the user's request.
- Product sources: [group modes](../product/group-modes.md), [groups/media policy](../product/groups-media-policy.md). Existing `DiscussionRuntime`, projection, operation identity and server ACL remain authoritative. No new controller, media graph, timer, schema, migration or admission rule.
- `MainCallProvider.tsx` and `RoomShell.tsx` are unchanged. The existing group slot mounts these components. The participants entry reuses the same panel/runtime. Shared panel/header work with Quân remains outside this change; agree that boundary before editing either shared file.

## Behavior

- Separate discussion/activity tabs. Empty/list/create states replace the permanently expanded form; roster selection never moves people. No host approval step.
- ACTIVITY: edit assignments/duration → save server preview → explicit start confirmation. Random grouping still comes from the server. Dirty/stale drafts cannot start; a lost response retains the same operation for reconciliation.
- Current group occupancy comes from `memberCount`; preview assignments are labelled `được phân`. The current projection does not expose the complete assigned roster of a running round. Do not infer it from occupancy or persist a draft as current authority.
- Search uses public eligibility metadata and includes eligible participants already in DISCUSSION. Host is excluded from activity assignment. Invalid/departed selections must be removed.
- Existing server timer, scope leave/rejoin, host transfer/help and cleanup remain unchanged. No manual activity end or host member-move action was added.
- Reload/reconciliation buttons appear on failed/stale/unknown states. Inputs are locked while an operation is pending or uncertain.

## Executed validation

Environment: Windows, pnpm 11.5.2, Node 26.13.1; Vite localhost; Chromium through the in-app browser. Browser fixture uses real product components, `RoomShell`, CSS and `DiscussionRuntime`, with fake command responses/public metadata. It has no auth, backend, RTP or private data.

- `pnpm install --frozen-lockfile`: exit 0, already up to date. The pnpm update-metadata lookup reported unavailable network; no package version was changed.
- `pnpm exec eslint` on changed TS/TSX files and the browser fixture: passed.
- `pnpm exec vitest run apps/web/src/features/live/room/RoomManagementPanel.test.ts apps/web/src/features/live/room/ActivityControls.test.ts`: 17/17 passed after final component edits.
- `pnpm check`: harness passed (55 passed, one platform skip), formatting/lint and all package/integration/browser typechecks passed. Tests: 1839 passed, two skipped, one failed. Failure: unchanged `apps/server/src/lib/media-installer.test.ts`, temporary worker installer cannot resolve `node-fetch` (`ERR_MODULE_NOT_FOUND`). The full gate is **not green**; its build stage was therefore not reached.
- `pnpm build` run separately: passed contracts/server/web; existing web bundle-size warning (>500 kB).
- `git diff --check`: passed.

Regression cases: automatic same-revision resync, eligible participant in DISCUSSION, host transfer, loss of host before confirmation, explicit start, stale draft, missing/invalid fields, uncertain create with stable request identity, random preview without start, edit/cancel duration, member rejoin/host help and shared monotonic deadline.

Browser steps actually executed:

1. Open `/test/browser/group-management/index.html`; inspect discussion list, open create form, submit empty fields and observe inline errors.
2. Switch activity tab; set two groups; random preview returns six assigned participants in two groups. Edit opens manual assignments; cancel returns to confirmed preview.
3. Search `NGỌC` and verify only Ngọc Mai is shown while assignment stays selected. Home switches/focuses discussion tab.
4. Simulate command transport failure; submit valid create form. Fields lock, `Kiểm tra kết quả` appears, retry remains uncertain with no new create intent.
5. Open participants → `Mở nhóm học tập`; verify same two-tab group UI.
6. Inspect 390 × 844 viewport: document width 390, no horizontal overflow, no scroll container inside `.group-workspace`; the existing panel owns scrolling. Check final input focus and spacing: label uses grid, 10 px gap, zero inherited label margin. The legacy DISCUSSION block-label rule is overridden only inside this feature.

## Images

- [Before](2026-12-19-group-management-before.png): user-supplied screenshot of the previous long panel, not a newly executed baseline test.
- [Discussion list](2026-12-19-group-management-discussion.jpg).
- [Server-response fixture preview](2026-12-19-group-management-preview.jpg).
- [Mobile activity editor](2026-12-19-group-management-mobile.jpg).
- [Final discussion form spacing](2026-12-19-group-management-form.jpg).

Images are UI fixture evidence only. The list/preview/mobile captures precede the final DISCUSSION-only spacing adjustment; the form image includes it.

## Limits and handoff

- No live multi-account group transition, real network reconnect/host transfer, browser media/isolation, TURN or staging acceptance was run in this task. Unit/fixture results do not prove those flows against a real server. Existing local recording account has an active call; it was not taken over.
- No recording UX or player change in this branch. No staging deployment.
- Before PR/merge: resolve the installer-test environment failure and rerun `pnpm check`; run host/member and multi-account flows against a current integrated build, including actual timer expiry and uncertain responses. Attach those results with the tested commit/build.

## Assignment mode refinement

Replaced the native mode select with two styled native radio choices. Browser fixture: click Random then ArrowLeft back to Manual; checked state and visible editor update correctly. Focus remains visible on the selected choice. [Screenshot](2026-12-19-group-management-mode.jpg). Focused regression suite remains 17/17; targeted ESLint passed. Earlier build/full-check results above precede this UI refinement.

## Validation presentation refinement

Field errors now have a shared icon/text layout with no negative margins. Activity duration/count errors stay inside their own field column; name errors describe only the name; assignment errors appear under the member-section legend, with no duplicate generic validation message. Controls/fieldsets reference errors through aria-describedby; invalid submit focuses the first affected field, and correction clears its error. No eligible participants is a neutral empty state with preview disabled.

Executed: 19/19 focused tests, targeted ESLint and web typecheck passed. Browser fixture: invalid name gets exactly one linked message; measured input-to-message gap is 10 px; focused invalid border and outline both use the error color. Correcting name then unassigning all members produces only the assignment error and focuses that section. The empty=1 fixture shows no red validation and a disabled preview button. [Error screenshot](2026-12-19-group-management-error.jpg). These are fixture/UI checks; earlier full-gate/build limits still apply.

## Create/cancel placement refinement

Moved DISCUSSION Cancel from the title row to the form footer, beside the primary Create action. Cancel remains available when eligibility is stale, and locked while an operation is sending/pending/unknown. Keyboard order is Cancel → Create. Browser fixture verified the footer and successful cancel back to the group list. Focused tests: 19/19 passed; targeted ESLint passed. [Footer screenshot](2026-12-19-group-management-actions.jpg).

Footer balance: Cancel/Create now use equal-width grid columns and 44 px height; primary label shortened to Tạo nhóm. Browser measured both at 149.67 × 44 px. Updated footer image; 19/19 focused tests and formatting check passed.

## Official shadcn replacement

At the user's explicit request, replaced the hand-built menu with the actual shadcn Base Nova component generated by the official shadcn CLI (add dropdown-menu). Source: https://ui.shadcn.com/docs/components/base/dropdown-menu . Added @base-ui/react 1.9.0, cn 0.5.2, lucide-react 1.94.0 and tw-animate-css 1.5.0 with the pnpm lockfile. Generated component formatting follows the repository; feature adapter uses RadioGroup/RadioItem with closeOnClick. Deleted bespoke positioning, popover handling and menu CSS. Scoped menu color variables preserve the existing app theme; animation/theme imports go through the existing Tailwind entry. Alias configuration supports subsequent official component installs.

Validated: web typecheck/build passed (existing bundle-size warning); 19/19 focused tests and targeted ESLint passed. Browser verified actual Base UI markup, checked item update through Enter and dismissal by Escape. [Official component screenshot](2026-12-19-group-management-shadcn.jpg). The earlier custom-menu screenshot is superseded. Full-gate limitations above remain unless a later entry explicitly replaces them.

Typography refinement: user requested smaller assignment text. Trigger and official menu radio items now use 13 px / 20 px line height. Browser computed style verified 13 px on both; screenshot updated. Targeted Prettier and git diff checks passed. No behavior change or extra regression run for this CSS-only adjustment.

Chevron refinement: scoped SVG/path fill to none and reduced stroke to 1.75 with the existing muted token. Browser verified no fill on SVG/path, 1.75 px stroke and themed muted color. [Trigger screenshot](2026-12-19-group-management-trigger.jpg). Targeted formatting/diff checks passed.

Assignment trigger refinement: shortened MAIN option/trigger label to Phòng chung and reduced width cap to 156 px (including narrow layout). Browser verified label and 156 px rendered width. Trigger image updated. Focused tests 19/19 and formatting check passed.

Removed the visible two-step indicator at the user's request. Edit → server preview → explicit start remains unchanged. Deleted the unused step styles. Focused tests 19/19, formatting and diff checks passed. No additional browser run for this markup-only removal; earlier screenshots may still show the step indicator.

Activity cancel refinement: footer now matches DISCUSSION with equal-width Hủy / Xem trước actions (browser: both 149.67 × 44 px). Cancel with a saved draft restores the confirmed preview; cancel on a new form discards local edits and shows Chuẩn bị hoạt động without sending save/start. Reopening starts a fresh form. Busy/unknown operation still locks cancellation. Browser verified new-form cancel. 20/20 focused regressions, targeted lint and web typecheck passed. [Activity footer image](2026-12-19-group-management-activity-actions.jpg).

Preview layout refinement: grouped duration/group-count/assigned-count into a compact summary, rendered assigned people with initials avatars, and moved Chỉnh sửa / Bắt đầu into the shared equal-width footer. Preview and explicit start confirmation remain separate; permissions and draft identity unchanged. Unknown/ineligible people are labelled Không còn hợp lệ. Browser single=1 fixture verified summary, member row and edit returning focus to duration. [Compact preview](2026-12-19-group-management-preview-compact.jpg). 20/20 focused tests, targeted lint and web typecheck passed.

## Discussion card and invitation refinements

Discussion cards now show name/count together, a concise waiting state for zero occupancy, and current participant names/avatars only from fresh eligibility metadata matching that group scope. Compact close action retains confirmation; close-all/create share a footer. Fixed a form-lifecycle regression uncovered by the close tests: a confirmed create cannot reopen after a later close operation. [Updated discussion card](2026-12-19-group-management-discussion-compact.jpg).

Added invitations owned by the existing DiscussionRuntime, derived only from ready GUIDANCE projections with MEMBER/MAIN and server canJoin for DISCUSSION. No socket/event/schema/controller duplication, no polling, and no auto-join. Runtime retains dismissal through resync and UI remount, resets identity on session/epoch/actor/generation change, removes revoked/closed/scope-invalid notices, and bounds dismissal memory to current groups. Multiple invitations appear one at a time. Join uses the existing command/ACL/media path; unknown delivery retains the original request with a retry action.

Toast is mounted through the existing ActivityRoundStatus entry used by the expanded call header, independent of the group panel. Neither MainCallProvider nor RoomShell was edited. While the call is minimized this header is unmounted; pending invitations appear when the call is reopened. Dismissal does not revoke the roster or prevent later joining through the group panel.

Executed checks: 46/46 targeted tests across runtime/toast/activity/group-panel/MainCallProvider passed. The final runtime/toast subset rerun passed 24/24 after bounding dismissal memory. Targeted ESLint and web typecheck passed. Browser invite=1 fixture verified a toast with no group panel, explicit join error state, Bỏ qua surviving syncing→ready, and a 390 px viewport with toast bounds 16–374 px. One Vite HMR fixture createRoot warning/blank page during concurrent checks required reloading the fixture; the reload restored it and responsive verification completed. No actual multi-account server notification/acceptance was run.

[Invitation toast image](2026-12-19-group-invitation-toast.jpg). New copy: Bạn được mời vào nhóm…, action Vào nhóm. Announcement/help/media/recording and server ACL are unchanged.

Final gate rerun: pnpm check passed harness, formatting, lint and package/integration/browser typechecks; test stage reported 1846 passed, two skipped and the same one unchanged media-installer failure resolving node-fetch in the temporary installer fixture. Full gate remains blocked; no tests were skipped/disabled to bypass it. Final web build passed separately (existing large-chunk warning), output index-CLdqSePP.js and index-xlYHyju9.css. MainCallProvider.tsx and RoomShell.tsx remain unchanged.

## Tailwind migration requested by the user

Removed group-management.css, discussion-invitation-toast.css and styles/shadcn.css. Their presentation rules now live as Tailwind classes directly on the feature TSX components. Scoped important modifiers protect against existing unlayered legacy meeting styles. Existing semantic class hooks remain for tests. The official shadcn menu implementation is unchanged; its popup theme variables moved into the feature adapter className, while Tailwind theme declarations and tw-animate-css import moved to the existing global.css entry. components.json now points to global.css for future CLI installs.

Executed after migration: 23/23 activity/panel/toast tests passed, targeted ESLint passed, production web build/typecheck passed (existing large-chunk warning). Browser re-verification was attempted but local browser access is unavailable in this chat; earlier screenshots predate this Tailwind migration and cannot prove visual parity for the current source. No runtime/business change intended.

Start-confirmation footer: replaced wrapping flex buttons with equal grid columns, shared 44 px minimum height, and short Quay lại / Bắt đầu labels. Explicit confirmation and existing start identity remain unchanged. Activity tests 11/11, targeted ESLint and diff checks passed. Browser unavailable; no new visual evidence claimed.

## Final review and regression fixes

Review found two additional edge cases and fixed them: (1) confirmed activity previews are blocked when any assigned participant is absent from current eligible candidates, even if the returned draft stale flag is not yet set; a concise actionable error requests editing. (2) invitation toast can recover the same uncertain discussion.join intent after header unmount/remount by reading its pending group identity from the existing runtime, rather than relying only on component-local state.

Added regressions for both cases. Targeted five-file suite: 48/48 passed. Targeted ESLint, web production typecheck/build and git diff --check passed. Final web output: index-r_vpRq4s.js / index-DF-CeBmm.css; existing large-chunk warning remains. No changed backend/contracts, MainCallProvider or RoomShell files; no stale imports of the removed feature CSS files. Browser access remains unavailable, so no new rendered-layout result is claimed after Tailwind migration.

The broad check caught a further regression from invitation refresh: legacy media projection test adapters omit groups, causing constructor refresh to throw before transport startup. Fixed by treating absent group metadata as no invitations (fail closed); did not change or weaken transport tests. Six-file targeted rerun: 57/57 passed, including all nine transport cases. Final pnpm test rerun: 1848 passed, two skipped, one failed; only the unchanged media-installer node-fetch resolution failure remains. Full check harness/format/lint and package/integration/browser typecheck stages had passed. Final web build after the guard passed (index-B9GVe092.js / index-DF-CeBmm.css), existing bundle-size warning. No backend/contracts files were modified to bypass the unrelated gate failure. No additional browser evidence claimed.

## Installer fixture fix (explicit follow-up request)

The earlier node-fetch gate blocker was traced to Windows junction resolution, not a missing dependency in the lockfile. mediasoup declares and has node-fetch installed. A temporary junction to pnpm's entire dependency directory exposed its relative package symlinks from the wrong temporary base, making realpath/import fail. The test fixture now locates each declared dependency through mediasoup's normal Node resolution search paths, resolves its real directory and links that absolute target individually into the temporary fixture. It supports scoped packages and keeps the existing real worker pack/download/hash assertions. No backend runtime dependency, installer patch, CI gate or assertion was removed/disabled.

Executed: targeted installer test passed (real worker prebuild/postinstall through loopback HTTP); targeted ESLint, formatting and git diff --check passed. The complete pnpm check is rerunning; a later result below supersedes the prior known blocker only if explicitly green.

Installer fix verification completed: full pnpm check passed (exit 0): harness, formatting, lint, all typecheck targets, 1849 tests passed with two existing skips, and contracts/server/web builds passed. This supersedes the earlier node-fetch blocker and red full-gate entries. Existing Vite >500 kB chunk warning remains. Executed on Windows with Node 26.13.1 / pnpm 11.5.2; no additional Linux recording or browser acceptance is implied.

Count validation copy refinement: over-limit count now says Tối đa N nhóm. using the actual candidate/selected limit; nonpositive/fractional input says Nhập số nguyên từ 1. This avoids the long wrapped message inside the half-width count column. Regression verifies limit text, field association/focus, no invalid save, and correction clearing the error. Activity suite 13/13 and targeted ESLint/format/diff checks passed. Earlier full pnpm check green predates this copy/test-only follow-up; browser remains unavailable.

Blur validation refinement: duration, count and activity group-name fields now track touched state independently. Leaving a field reveals its current validation error without submitting; corrected values clear errors immediately, later invalid edits stay live, and cancel resets touched state. No focus stealing on blur. Regression reproduces count=5 → focus name → concise limit message, no save command, correction and cancel reset. Activity/panel tests 23/23, targeted lint and web typecheck passed. The earlier full pnpm check green predates this follow-up.
