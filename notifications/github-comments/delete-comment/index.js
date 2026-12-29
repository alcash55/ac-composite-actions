/**
* Deletes every unmanaged comment on a pull request whose body carries one of
* the known headings ('Markdown Checks', 'Broken Links', 'Spell Check', or a
* legacy heading), so send-comment can post a fresh one.
*/

/**
* Represents a pull request comment
* @typedef {object} PullRequestComment
* @property {number} id - the id of the comment
* @property {string} body - body of the comment
* @property {string} user - user who wrote the comment
*/

import { Octokit } from '@octokit/rest';
import * as core from '@actions/core';
import { pathToFileURL } from 'node:url';
import { parsePrNumber, parseRepo, requireEnv } from '../config.js';

const CURRENT_HEADINGS = [
  '# Markdown Checks',
  '# Broken Links',
  '# Spell Check',
  '# Too many spelling errors to list in full, fix these files to see each issue',
  // The overflow heading before its typo was fixed. Kept so comments posted
  // under it still get deleted.
  '# Too many errors to show full message, fix errors to show fill issue list',
];

// Comments written by upsert-comment own their lifecycle through this marker.
// Their text can echo PR content (a filename containing "# Spell Check"), so a
// heading match alone must never make delete-comment remove them.
const MANAGED_MARKER_PREFIX = '<!-- ac-composite-actions:';

const isManaged = (comment) => Boolean(comment.body?.startsWith(MANAGED_MARKER_PREFIX));

const LEGACY_HEADINGS = ['### **Style Errors**', '### **Bad Links**', '### **Filenames with Blanks**'];

/**
* Reads and validates the environment variables this script depends on.
* @returns {{ owner: string, repo: string, prNumber: number, token: string }}
*/
export function readConfig(env = process.env) {
  requireEnv(env, ['ORG', 'PR_NUMBER', 'GH_TOKEN']);
  const { owner, repo } = parseRepo(env.ORG);
  const prNumber = parsePrNumber(env.PR_NUMBER);

  return { owner, repo, prNumber, token: env.GH_TOKEN };
}

/**
* Retrieves all comments found in PR.
* @see https://docs.github.com/en/rest/issues/comments?apiVersion=2022-11-28#list-issue-comments
* @async
* @param {InstanceType<typeof Octokit>} octokit
* @param {{ owner: string, repo: string, prNumber: number }} config
* @return {Promise<PullRequestComment[]>}
*/
export async function getAllComments(octokit, { owner, repo, prNumber }) {
  // Paginated: a busy PR has more than the 30 comments one page returns, and
  // a match past the first page used to survive and pile up.
  const comments = await octokit.paginate(octokit.rest.issues.listComments, {
    owner,
    repo,
    issue_number: prNumber,
    per_page: 100,
  });

  if (!comments.length) {
    core.notice('No comments have been made');
  }

  return comments;
}

/**
* Finds the most recent comment matching one of our own headings.
*
* A first-ever run on a PR has no previous comment by definition — that is
* the normal, expected case, not a failure, so this returns `undefined`
* rather than exiting the process. Exiting here previously killed the whole
* action before the "send comment" step could run at all.
* @function filterComments
* @param {PullRequestComment[]} commentList
* @return {number | undefined} - id of the comment that will be deleted, if no id return undefined
*/
export function filterComments(commentList) {
  const filteredCommentList = commentList.filter((comment) =>
    !isManaged(comment) && CURRENT_HEADINGS.some((text) => comment.body?.includes(text))
  );

  if (!filteredCommentList.length) {
    core.notice('No matching comments');
    return undefined;
  }

  const lastComment = filteredCommentList.pop()?.id;

  core.info(`matching comment ID: ${lastComment}`);

  return lastComment;
}

/**
* Finds the most recent comment matching a legacy (pre-rewrite) heading.
* Same "no match is normal" rule as {@link filterComments}.
* @param {PullRequestComment[]} commentList
* @return {number | undefined}
*/
export function filterLegacyComments(commentList) {
  const filteredCommentList = commentList.filter((comment) =>
    !isManaged(comment) && LEGACY_HEADINGS.some((text) => comment.body?.includes(text))
  );

  if (!filteredCommentList.length) {
    core.notice('No matching legacy comments');
    return undefined;
  }

  return filteredCommentList.pop()?.id;
}

/**
* Deletes the specified comment.
* @see https://docs.github.com/en/rest/issues/comments?apiVersion=2022-11-28#delete-an-issue-comment
* @async
* @param {InstanceType<typeof Octokit>} octokit
* @param {{ owner: string, repo: string }} config
* @param {number} commentId - The ID of the comment to be deleted.
*/
export async function deleteComment(octokit, { owner, repo }, commentId) {
  await octokit.rest.issues.deleteComment({ owner, repo, comment_id: commentId });
  core.notice(`comment #${commentId} deleted`);
}

export async function run() {
  const config = readConfig();
  const octokit = new Octokit({ auth: config.token });

  const commentList = await getAllComments(octokit, config);

  const mostRecentCommentId = filterComments(commentList);
  if (mostRecentCommentId) {
    await deleteComment(octokit, config, mostRecentCommentId);
  }

  // Independent of whether a current-style comment was found — a PR can be
  // mid-migration and have only a legacy comment, or only a current one.
  // **Once New Static Analysis is completely adopted this will be removed**
  const legacyCommentId = filterLegacyComments(commentList);
  if (legacyCommentId) {
    await deleteComment(octokit, config, legacyCommentId);
    core.notice(`Legacy comment #${legacyCommentId} deleted`);
  }
}

// Run only as the entry point, so tests can import helpers. Checking NODE_ENV
// instead made the action a silent no-op in jobs that set NODE_ENV=test.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await run();
  } catch (e) {
    core.setFailed(`Delete Comment Action Failed with error: ${e.message}`);
  }
}
