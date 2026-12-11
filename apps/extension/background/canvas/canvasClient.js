// @ts-check
import { ASSIGNMENT_STATUS } from '../../shared/types.js';
import { DocumentIndex, parseDocument } from '../../shared/files/documentParser.js';

export const POLYU_CANVAS_BASE = 'https://canvas.polyu.edu.hk';

/** Accept a school Canvas address such as "canvas.school.edu" or "https://school.instructure.com/". */
export function normalizeCanvasUrl(value) {
  const raw = String(value || '').trim() || POLYU_CANVAS_BASE;
  let url;
  try { url = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw); } catch { throw new Error('Enter your Canvas address, e.g. https://canvas.school.edu'); }
  if (url.protocol !== 'https:') throw new Error('Canvas address must use https.');
  return url.origin;
}

export function stripHtml(html = '') {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseNextLink(linkHeader = '') {
  if (!linkHeader) return null;
  const parts = String(linkHeader).split(',');
  for (const part of parts) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="next"/i);
    if (match) return match[1];
  }
  return null;
}

/**
 * PolyU Canvas LMS client using the user's existing authenticated browser session.
 * Supports Link-header pagination, full assignment instructions, modules,
 * and course attachment downloading + indexing. Never stores PolyU credentials.
 */
export class PolyUCanvasClient {
  /**
   * @param {{ baseUrl?: string, fetchImpl?: typeof fetch }} [opts]
   */
  constructor(opts = {}) {
    this.baseUrl = (opts.baseUrl || POLYU_CANVAS_BASE).replace(/\/+$/, '');
    this.fetchImpl = opts.fetchImpl || globalThis.fetch;
  }

  async _getPaginatedJson(pathOrUrl, maxPages = 10) {
    const results = [];
    let nextUrl = pathOrUrl.startsWith('http') ? pathOrUrl : `${this.baseUrl}${pathOrUrl}`;

    for (let page = 0; page < maxPages && nextUrl; page++) {
      const res = await this.fetchImpl(nextUrl, {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (res.status === 401 || res.status === 403) {
        throw new Error(`Not signed in to Canvas. Please log in at ${this.baseUrl} in a tab first.`);
      }
      if (!res.ok) {
        throw new Error(`Canvas API error (${res.status}) on ${nextUrl}`);
      }
      const data = await res.json();
      if (Array.isArray(data)) results.push(...data);
      else if (data) results.push(data);

      nextUrl = parseNextLink(res.headers?.get?.('link') || '');
    }
    return results;
  }

  async getCourses() {
    const raw = await this._getPaginatedJson('/api/v1/courses?enrollment_state=active&include[]=term&per_page=100');
    return raw
      .filter((c) => c && c.id && c.name)
      .map((c) => ({
        id: String(c.id),
        code: c.course_code || '',
        name: c.name,
        term: c.term?.name || '',
        url: `${this.baseUrl}/courses/${c.id}`,
      }));
  }

  async getCourseAssignments(courseId, courseName = '') {
    const raw = await this._getPaginatedJson(
      `/api/v1/courses/${encodeURIComponent(courseId)}/assignments?include[]=submission&order_by=due_at&per_page=100`
    );
    return raw.map((a) => {
      const subState = a.submission?.workflow_state || 'unsubmitted';
      const defaultStatus =
        subState === 'graded'
          ? ASSIGNMENT_STATUS.GRADED
          : subState === 'submitted'
          ? ASSIGNMENT_STATUS.SUBMITTED
          : ASSIGNMENT_STATUS.TODO;
      return {
        id: String(a.id),
        courseId: String(courseId),
        courseName,
        title: a.name || 'Untitled Assignment',
        dueAt: a.due_at || null,
        pointsPossible: a.points_possible ?? null,
        instructions: stripHtml(a.description || ''),
        submissionTypes: Array.isArray(a.submission_types) ? a.submission_types : [],
        submitted: subState === 'submitted' || subState === 'graded',
        score: a.submission?.score ?? null,
        status: defaultStatus,
        url: a.html_url || `${this.baseUrl}/courses/${courseId}/assignments/${a.id}`,
      };
    });
  }

  async getAnnouncements(courseIds = []) {
    if (!courseIds.length) return [];
    const params = courseIds.map((id) => `context_codes[]=course_${encodeURIComponent(id)}`).join('&');
    const raw = await this._getPaginatedJson(`/api/v1/announcements?${params}&per_page=50`).catch(() => []);
    return raw.map((an) => ({
      id: String(an.id),
      title: an.title || 'Announcement',
      message: stripHtml(an.message || ''),
      postedAt: an.posted_at || null,
      contextCode: an.context_code || '',
      url: an.html_url || '',
    }));
  }

  async getCourseModules(courseId) {
    const raw = await this._getPaginatedJson(`/api/v1/courses/${encodeURIComponent(courseId)}/modules?include[]=items&per_page=50`).catch(() => []);
    return raw.map((m) => ({
      id: String(m.id),
      courseId: String(courseId),
      name: m.name || 'Module',
      items: Array.isArray(m.items)
        ? m.items.map((it) => ({ id: String(it.id), title: it.title || '', type: it.type || '', url: it.html_url || '' }))
        : [],
    }));
  }

  async getCourseFiles(courseId) {
    const raw = await this._getPaginatedJson(`/api/v1/courses/${encodeURIComponent(courseId)}/files?per_page=100`).catch(() => []);
    return raw.map((f) => ({
      id: String(f.id),
      courseId: String(courseId),
      name: f.display_name || f.filename || 'file',
      contentType: f['content-type'] || '',
      size: f.size || 0,
      url: f.url || '',
      updatedAt: f.updated_at || null,
    }));
  }

  /**
   * Downloads supported course attachments using the authenticated Canvas session,
   * parses them with DocumentParser, and indexes them into a searchable DocumentIndex.
   */
  async downloadAndIndexCourseFiles(files, docIndex = new DocumentIndex(), maxFiles = 20) {
    const indexed = [];
    for (const f of (files || []).slice(0, maxFiles)) {
      if (!f.url) continue;
      try {
        const res = await this.fetchImpl(f.url, { method: 'GET', credentials: 'include' });
        if (!res.ok) continue;
        const buf = await res.arrayBuffer();
        const parsed = await parseDocument(f.name, buf);
        const docRecord = {
          ...parsed,
          courseId: String(f.courseId || ''),
          url: f.url,
          officialCourseMaterial: true,
        };
        const chunkCount = docIndex.addDocument(docRecord);
        indexed.push({ fileId: f.id, filename: f.name, chunkCount, summary: parsed.summary });
      } catch {
        // Skip unreachable or unsupported file
      }
    }
    return { indexed, index: docIndex };
  }

  async syncAll(existingStatuses = {}) {
    const courses = await this.getCourses();
    const assignmentsNested = await Promise.all(
      courses.map((c) => this.getCourseAssignments(c.id, c.code || c.name).catch(() => []))
    );
    const assignments = assignmentsNested.flat().map((a) => ({
      ...a,
      status: a.submitted ? a.status : existingStatuses[a.id] || a.status,
    }));

    assignments.sort((a, b) => {
      if (!a.dueAt && !b.dueAt) return 0;
      if (!a.dueAt) return 1;
      if (!b.dueAt) return -1;
      return new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime();
    });

    const announcements = await this.getAnnouncements(courses.map((c) => c.id));
    const filesNested = await Promise.all(courses.map((c) => this.getCourseFiles(c.id)));
    const modulesNested = await Promise.all(courses.map((c) => this.getCourseModules(c.id)));

    return {
      syncedAt: Date.now(),
      courses,
      assignments,
      announcements,
      modules: modulesNested.flat(),
      files: filesNested.flat(),
    };
  }
}
