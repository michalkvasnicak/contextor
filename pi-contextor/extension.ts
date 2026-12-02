import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Container, fuzzyFilter, MouseRegion, Text } from '@earendil-works/pi-tui';

const MESSAGE_TYPE = 'contextor-features';
const QUERY_ENTRY_TYPE = 'contextor-query';
const INDEX_TIMEOUT_MS = 120_000;
const LIST_CACHE_MS = 2_000;
const MAX_SUGGESTIONS = 20;
const COMPLETION_PREFIX = /(?:^|\s)(#([^\s#{}]*))$/u;
const FEATURE_REFERENCE = /#\{([^\s{}]+)\}/gu;

const CLI_INSTALL_HELP =
  'The Contextor CLI (`contextor`) was not found on Pi’s PATH. ' +
  'Download the archive for this OS and CPU from https://github.com/michalkvasnicak/contextor/releases/latest, ' +
  'extract it, and put the `contextor` executable in a directory on Pi’s PATH. ' +
  'Verify with `contextor --version`, then run `contextor index` in the project and retry.';

class ContextorNotFoundError extends Error {}

type QueryResult = { locations: string } | { error: unknown };

export default function (pi: ExtensionAPI): void {
  const draftQueries = new Map<string, Promise<QueryResult>>();
  const clickedExpansion = new WeakMap<object, { global: boolean; open: boolean }>();
  let featureListCache: { request: Promise<string[]>; expiresAt: number } | undefined;

  async function runContextor(cwd: string, args: string[], timeout = 5_000): Promise<string> {
    const result = await pi.exec('contextor', args, { cwd, timeout });
    if (result.code !== 0) {
      const stderr = result.stderr.trim();
      // Pi reports spawn failures through stderr rather than throwing them.
      if (stderr === 'spawn contextor ENOENT') {
        throw new ContextorNotFoundError(CLI_INSTALL_HELP);
      }
      throw new Error(stderr || `contextor exited with code ${result.code}`);
    }
    return result.stdout.trim();
  }

  async function queryFeature(cwd: string, feature: string): Promise<QueryResult> {
    try {
      return { locations: await runContextor(cwd, ['query', '--', feature]) };
    } catch (error) {
      return { error };
    }
  }

  async function collectContext(prompt: string, ctx: ExtensionContext) {
    const features = [
      ...new Set(Array.from(prompt.matchAll(FEATURE_REFERENCE), (match) => match[1])),
    ];
    const queries = features.map(
      (feature) => draftQueries.get(feature) ?? queryFeature(ctx.cwd, feature),
    );
    draftQueries.clear();
    const results = await Promise.all(queries);
    const attached: string[] = [];
    const blocks: string[] = [];
    let cliMissing = false;
    for (const [index, feature] of features.entries()) {
      const result = results[index];
      if ('error' in result) {
        if (result.error instanceof ContextorNotFoundError) {
          cliMissing = true;
        } else {
          ctx.ui.notify(`Contextor could not query ${feature}: ${String(result.error)}`, 'warning');
        }
        continue;
      }
      attached.push(feature);
      blocks.push(`#{${feature}}\n${result.locations || '(no indexed matches)'}`);
    }
    const sections: string[] = [];
    if (blocks.length > 0) {
      sections.push(
        `Contextor feature locations (paths relative to the working directory):\n\n${blocks.join('\n\n')}`,
      );
    }
    if (cliMissing) sections.push(CLI_INSTALL_HELP);
    if (sections.length > 0) {
      return { content: sections.join('\n\n'), features: attached };
    }
  }

  pi.registerEntryRenderer<{ feature: string; locations: string }>(
    QUERY_ENTRY_TYPE,
    (entry, _options, theme) => {
      if (!entry.data) return undefined;
      const { feature, locations } = entry.data;
      const title = theme.fg('muted', `Contextor: ${feature}`);
      return new Text(`${title}\n${locations || '(no indexed matches)'}`, 1, 0);
    },
  );

  pi.registerCommand('contextor:query', {
    description: 'Look up an exact feature identifier in the Contextor index',
    handler: async (args, ctx) => {
      const feature = args.trim();
      if (!feature) {
        ctx.ui.notify('Usage: /contextor:query <feature>', 'warning');
        return;
      }
      const result = await queryFeature(ctx.cwd, feature);
      if ('error' in result) {
        ctx.ui.notify(`Contextor could not query ${feature}: ${String(result.error)}`, 'error');
        return;
      }
      pi.appendEntry(QUERY_ENTRY_TYPE, { feature, locations: result.locations });
    },
  });

  pi.registerCommand('contextor:index', {
    description: 'Create or update the Contextor index for the current project',
    handler: async (_args, ctx) => {
      ctx.ui.setStatus('contextor', 'Contextor: indexing…');
      try {
        const summary = await runContextor(ctx.cwd, ['index'], INDEX_TIMEOUT_MS);
        draftQueries.clear();
        featureListCache = undefined;
        ctx.ui.notify(summary ? `Contextor: ${summary}` : 'Contextor index updated', 'info');
      } catch (error) {
        ctx.ui.notify(`Contextor could not update the index: ${String(error)}`, 'error');
      } finally {
        ctx.ui.setStatus('contextor', undefined);
      }
    },
  });

  pi.on('session_start', (_event, ctx) => {
    draftQueries.clear();
    featureListCache = undefined;
    if (ctx.mode !== 'tui') return;

    async function listFeatures(): Promise<string[]> {
      try {
        const output = await runContextor(ctx.cwd, ['features', '--format', 'json']);
        const features: unknown = JSON.parse(output);
        if (!Array.isArray(features) || !features.every((feature) => typeof feature === 'string')) {
          throw new Error('expected a JSON array of feature identifiers');
        }
        return features;
      } catch (error) {
        if (error instanceof ContextorNotFoundError) {
          ctx.ui.notify(error.message, 'error');
        } else {
          ctx.ui.notify(`Contextor could not list features: ${String(error)}`, 'warning');
        }
        return [];
      }
    }

    ctx.ui.addAutocompleteProvider((current) => ({
      triggerCharacters: ['#'],
      async getSuggestions(lines, cursorLine, cursorCol, options) {
        const beforeCursor = (lines[cursorLine] ?? '').slice(0, cursorCol);
        const match = beforeCursor.match(COMPLETION_PREFIX);
        if (!match) return current.getSuggestions(lines, cursorLine, cursorCol, options);

        if (!featureListCache || Date.now() >= featureListCache.expiresAt) {
          const cache = {
            request: listFeatures().finally(() => {
              cache.expiresAt = Date.now() + LIST_CACHE_MS;
            }),
            expiresAt: Infinity,
          };
          featureListCache = cache;
        }
        const features = await featureListCache.request;
        if (options.signal.aborted) return null;
        const candidates = match[2]
          ? fuzzyFilter(features, match[2], (feature) => feature)
          : features;
        const items = candidates.slice(0, MAX_SUGGESTIONS).map((feature) => ({
          label: feature,
          value: `#{${feature}}`,
        }));
        return items.length > 0 ? { prefix: match[1], items } : null;
      },
      applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
        const feature = prefix.startsWith('#')
          ? item.value.match(/^#\{([^\s{}]+)\}$/u)?.[1]
          : undefined;
        if (feature === undefined) {
          return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
        }
        if (!draftQueries.has(feature)) draftQueries.set(feature, queryFeature(ctx.cwd, feature));

        const line = lines[cursorLine] ?? '';
        const start = cursorCol - prefix.length;
        const suffix = line.slice(cursorCol);
        const insertion = suffix ? item.value : `${item.value} `;
        const updated = [...lines];
        updated[cursorLine] = `${line.slice(0, start)}${insertion}${suffix}`;
        return { lines: updated, cursorLine, cursorCol: start + insertion.length };
      },
      shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
        return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
      },
    }));
  });

  pi.on('before_agent_start', async (event, ctx) => {
    if (event.messageType !== 'user') return;
    const context = await collectContext(event.prompt, ctx);
    if (context) {
      return {
        message: {
          customType: MESSAGE_TYPE,
          content: context.content,
          details: context.features,
          display: true,
        },
      };
    }
  });

  // Steering and follow-up messages can enter an active run without before_agent_start.
  pi.on('input', async (event, ctx) => {
    if (!event.streamingBehavior) return;
    const context = await collectContext(event.text, ctx);
    if (context) return { action: 'transform', text: `${event.text}\n\n${context.content}` };
  });

  pi.registerMessageRenderer(MESSAGE_TYPE, (message, { expanded, outputPad }, theme) => {
    const features = message.details as string[] | undefined;
    const summary = features?.map((feature) => `#{${feature}}`).join(', ');
    const title = summary ? `Contextor: ${summary}` : 'Contextor: CLI unavailable';
    if (typeof message.content !== 'string')
      return new Text(theme.fg('muted', title), outputPad, 0);

    // Keep clicks across renderer rebuilds, but let Ctrl+O reset the row to Pi's global state.
    const clicked = clickedExpansion.get(message);
    if (clicked && clicked.global !== expanded) clickedExpansion.delete(message);
    let open = clicked?.global === expanded ? clicked.open : expanded;
    const row = new Container();
    const heading = new Text('', outputPad, 0);
    const details = new Text(message.content, outputPad, 0);

    function updateRow() {
      heading.setText(theme.fg('muted', `${open ? '▾' : '▸'} ${title}`));
      if (open) row.addChild(details);
      else row.removeChild(details);
    }

    row.addChild(
      new MouseRegion(heading, (event) => {
        if (event.type !== 'click' || event.button !== 'left') return;
        open = !open;
        clickedExpansion.set(message, { global: expanded, open });
        updateRow();
        return { handled: true };
      }),
    );
    updateRow();
    return row;
  });
}
