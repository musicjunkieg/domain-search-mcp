/**
 * Project Analyzer Service (Workers edition — GitHub only).
 *
 * Extracts context from GitHub repositories to generate more relevant domain
 * name suggestions.
 *
 * NOTE: Cloudflare Workers have no local filesystem, so local-directory
 * scanning is unavailable here. Local paths degrade gracefully (empty context
 * + a note) instead of throwing. GitHub repositories are analyzed via the
 * GitHub REST API.
 */

import { logger } from '../utils/logger.js';
import { getEnvVar } from '../runtime.js';
import { detectIndustry, segmentWords } from '../utils/semantic-engine.js';

// ═══════════════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Extracted project context for domain suggestion.
 */
export interface ProjectContext {
  /** Project name from manifest */
  name: string;
  /** Project description */
  description?: string;
  /** Detected industry (tech, finance, health, etc.) */
  industry?: string;
  /** Keywords extracted from project */
  keywords: string[];
  /** Brand-worthy words for inspiration */
  brandWords: string[];
  /** Source of the project (local or github) */
  source: 'local' | 'github';
  /** Repository URL if applicable */
  repositoryUrl?: string;
}

/**
 * Analysis result with metadata.
 */
export interface ProjectAnalysisResult {
  /** Extracted project context */
  project: ProjectContext;
  /** Files that were analyzed */
  extractedFrom: string[];
  /** Insights about the project */
  insights: string[];
  /** Any warnings during analysis */
  warnings: string[];
}

// ═══════════════════════════════════════════════════════════════════════════
// MANIFEST PARSERS
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Parse package.json for Node.js projects.
 */
function parsePackageJson(content: string): Partial<ProjectContext> {
  try {
    const pkg = JSON.parse(content) as {
      name?: string;
      description?: string;
      keywords?: string[];
      repository?: string | { url?: string };
    };

    const result: Partial<ProjectContext> = {};

    if (pkg.name) {
      result.name = pkg.name.replace(/^@[^/]+\//, ''); // Remove scope
    }

    if (pkg.description) {
      result.description = pkg.description;
    }

    if (pkg.keywords && Array.isArray(pkg.keywords)) {
      result.keywords = pkg.keywords;
    }

    // Extract repository URL
    if (pkg.repository) {
      if (typeof pkg.repository === 'string') {
        result.repositoryUrl = pkg.repository;
      } else if (pkg.repository.url) {
        result.repositoryUrl = pkg.repository.url.replace(/^git\+/, '').replace(/\.git$/, '');
      }
    }

    return result;
  } catch (error) {
    logger.warn('Failed to parse package.json', { error });
    return {};
  }
}

/**
 * Parse README for description and keywords.
 */
function parseReadme(content: string): { description?: string; keywords: string[] } {
  const result: { description?: string; keywords: string[] } = { keywords: [] };

  // Get first paragraph after # header as description
  const lines = content.split('\n');
  let foundHeader = false;
  const descLines: string[] = [];

  for (const line of lines) {
    if (line.startsWith('#')) {
      if (foundHeader) break; // Stop at next header
      foundHeader = true;
      continue;
    }
    if (foundHeader && line.trim()) {
      descLines.push(line.trim());
      if (descLines.length >= 3) break; // Max 3 lines
    }
  }

  if (descLines.length > 0) {
    result.description = descLines.join(' ').slice(0, 300);
  }

  // Extract potential keywords from headers and bold text
  const headers = content.match(/^#+\s+(.+)$/gm) || [];
  const boldText = content.match(/\*\*([^*]+)\*\*/g) || [];

  const potentialKeywords = [
    ...headers.map(h => h.replace(/^#+\s+/, '').toLowerCase()),
    ...boldText.map(b => b.replace(/\*\*/g, '').toLowerCase()),
  ];

  // Filter to meaningful keywords
  result.keywords = potentialKeywords
    .flatMap(k => k.split(/\s+/))
    .filter(k => k.length >= 3 && k.length <= 15)
    .filter(k => /^[a-z]+$/.test(k))
    .slice(0, 10);

  return result;
}

// ═══════════════════════════════════════════════════════════════════════════
// MAIN ANALYZER FUNCTIONS
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Note returned when local filesystem scanning is requested on the hosted
 * Cloudflare server.
 */
const LOCAL_UNAVAILABLE_NOTE =
  'Local filesystem scanning is unavailable on the hosted (Cloudflare) server; ' +
  'provide a GitHub repo URL (owner/repo) instead.';

/**
 * "Analyze" a local project directory.
 *
 * Workers have no filesystem, so this degrades gracefully: it returns the same
 * result shape with empty/unknown extracted fields plus a note explaining that
 * a GitHub repo URL should be provided instead. It does NOT throw.
 */
export async function analyzeLocalProject(
  projectPath: string,
  _options: { includeSourceFiles?: boolean } = {},
): Promise<ProjectAnalysisResult> {
  const context: ProjectContext = {
    name: '',
    source: 'local',
    keywords: [],
    brandWords: [],
  };

  return {
    project: context,
    extractedFrom: [],
    insights: [],
    warnings: [LOCAL_UNAVAILABLE_NOTE],
  };
}

/**
 * Build GitHub API request headers (with optional auth token).
 */
function buildGitHubHeaders(accept: string): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': 'domain-search-mcp-worker',
    'Accept': accept,
  };
  const token = getEnvVar('GITHUB_TOKEN');
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

/**
 * Analyze a GitHub repository via its API.
 */
export async function analyzeGitHubProject(
  repoUrl: string,
  _options: { includeSourceFiles?: boolean } = {},
): Promise<ProjectAnalysisResult> {
  const extractedFrom: string[] = [];
  const insights: string[] = [];
  const warnings: string[] = [];

  // Parse GitHub URL (supports both full URLs and owner/repo shorthand)
  let owner: string | undefined;
  let repo: string | undefined;

  const urlMatch = repoUrl.match(/github\.com\/([^/]+)\/([^/]+)/);
  if (urlMatch) {
    owner = urlMatch[1];
    repo = urlMatch[2];
  } else {
    const shorthandMatch = repoUrl.match(/^([^/\s]+)\/([^/\s]+)$/);
    if (shorthandMatch) {
      owner = shorthandMatch[1];
      repo = shorthandMatch[2];
    }
  }

  if (!owner || !repo) {
    throw new Error(`Invalid GitHub URL: ${repoUrl}`);
  }

  const cleanRepo = repo.replace(/\.git$/, '');
  const apiBase = `https://api.github.com/repos/${owner}/${cleanRepo}`;

  const context: Partial<ProjectContext> = {
    source: 'github',
    repositoryUrl: `https://github.com/${owner}/${cleanRepo}`,
    keywords: [],
    brandWords: [],
  };

  try {
    // Fetch repo metadata
    const repoResponse = await fetch(apiBase, {
      headers: buildGitHubHeaders('application/vnd.github+json'),
    });

    if (!repoResponse.ok) {
      throw new Error(`GitHub API error: ${repoResponse.status}`);
    }

    const repoData = (await repoResponse.json()) as {
      name?: string;
      description?: string;
      topics?: string[];
      language?: string;
    };

    if (repoData.name) {
      context.name = repoData.name;
    }

    if (repoData.description) {
      context.description = repoData.description;
    }

    if (repoData.topics && Array.isArray(repoData.topics)) {
      context.keywords = repoData.topics;
      insights.push(`Found ${repoData.topics.length} GitHub topics`);
    }

    if (repoData.language) {
      insights.push(`Primary language: ${repoData.language}`);
    }

    extractedFrom.push('GitHub API (repository metadata)');
  } catch (error) {
    warnings.push(`Failed to fetch GitHub metadata: ${error}`);
  }

  // Fetch README for description + keyword extraction
  try {
    const readmeResponse = await fetch(`${apiBase}/readme`, {
      headers: buildGitHubHeaders('application/vnd.github.raw'),
    });

    if (readmeResponse.ok) {
      const readmeContent = await readmeResponse.text();
      const parsed = parseReadme(readmeContent);
      if (!context.description && parsed.description) {
        context.description = parsed.description;
      }
      if (parsed.keywords.length > 0) {
        context.keywords = [...(context.keywords || []), ...parsed.keywords];
      }
      extractedFrom.push('README');
    }
  } catch {
    // Ignore - README may be missing
  }

  // Try to fetch package.json for additional context
  try {
    const pkgResponse = await fetch(`${apiBase}/contents/package.json`, {
      headers: buildGitHubHeaders('application/vnd.github.raw'),
    });

    if (pkgResponse.ok) {
      const pkgContent = await pkgResponse.text();
      const parsed = parsePackageJson(pkgContent);
      if (parsed.keywords) {
        context.keywords = [...(context.keywords || []), ...parsed.keywords];
      }
      if (!context.description && parsed.description) {
        context.description = parsed.description;
      }
      extractedFrom.push('package.json');
    }
  } catch {
    // Ignore - not a Node.js project
  }

  // Generate brand words from name
  if (context.name) {
    const nameWords = segmentWords(context.name);
    context.brandWords = nameWords.filter(w => w.length >= 3);
  }

  // Detect industry
  const allWords = [
    ...(context.keywords || []),
    ...(context.description?.toLowerCase().split(/\s+/) || []),
  ];
  context.industry = detectIndustry(allWords) || undefined;

  if (context.industry) {
    insights.push(`Detected industry: ${context.industry}`);
  }

  // Deduplicate keywords
  context.keywords = [...new Set(context.keywords)];

  if (!context.name) {
    context.name = cleanRepo;
  }

  return {
    project: context as ProjectContext,
    extractedFrom,
    insights,
    warnings,
  };
}

/**
 * Analyze a project from path or URL.
 *
 * Automatically detects if input is a GitHub URL/owner-repo or a local path.
 * Local paths are unsupported on Workers and degrade gracefully.
 */
export async function analyzeProject(
  pathOrUrl: string,
  options: { includeSourceFiles?: boolean } = {},
): Promise<ProjectAnalysisResult> {
  // Check if it's a GitHub URL or owner/repo shorthand
  const isGitHub =
    pathOrUrl.includes('github.com') ||
    (/^[^/\s.]+\/[^/\s]+$/.test(pathOrUrl) && !pathOrUrl.startsWith('.'));

  if (isGitHub) {
    return analyzeGitHubProject(pathOrUrl, options);
  }

  // Otherwise treat as local path (unsupported on Workers)
  return analyzeLocalProject(pathOrUrl, options);
}
