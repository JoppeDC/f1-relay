import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../src/markdown.js';

describe('renderMarkdown', () => {
  it('renders ## and ### as h2 and h3', () => {
    expect(renderMarkdown('## Message shape')).toBe('<h2>Message shape</h2>');
    expect(renderMarkdown('### Reconnecting')).toBe('<h3>Reconnecting</h3>');
  });

  it('wraps prose in a paragraph', () => {
    expect(renderMarkdown('Every message is the complete state.')).toBe(
      '<p>Every message is the complete state.</p>',
    );
  });

  it('joins wrapped lines into one paragraph and splits on a blank line', () => {
    expect(renderMarkdown('one\ntwo\n\nthree')).toBe('<p>one two</p>\n<p>three</p>');
  });

  it('escapes HTML in prose so feed-sourced examples cannot inject markup', () => {
    expect(renderMarkdown('a < b & c > d')).toBe('<p>a &lt; b &amp; c &gt; d</p>');
  });

  it('renders inline code, bold and links', () => {
    expect(renderMarkdown('use `display` here')).toBe('<p>use <code>display</code> here</p>');
    expect(renderMarkdown('**always** full state')).toBe(
      '<p><strong>always</strong> full state</p>',
    );
    expect(renderMarkdown('see [the repo](https://example.com/r)')).toBe(
      '<p>see <a href="https://example.com/r">the repo</a></p>',
    );
  });

  it('escapes HTML inside inline code', () => {
    expect(renderMarkdown('`<script>`')).toBe('<p><code>&lt;script&gt;</code></p>');
  });

  it('leaves markup inside inline code literal', () => {
    expect(renderMarkdown('`**not bold**`')).toBe('<p><code>**not bold**</code></p>');
  });

  it('renders a table with a header row', () => {
    const md = ['| Field | Meaning |', '|-------|---------|', '| `display` | Resolved |'].join(
      '\n',
    );
    expect(renderMarkdown(md)).toBe(
      '<table><thead><tr><th>Field</th><th>Meaning</th></tr></thead>' +
        '<tbody><tr><td><code>display</code></td><td>Resolved</td></tr></tbody></table>',
    );
  });

  it('renders a fenced code block with its language and escaped contents', () => {
    expect(renderMarkdown('```json\n{"v":1}\n```')).toBe(
      '<pre><code class="language-json">{&quot;v&quot;:1}</code></pre>',
    );
  });

  it('keeps a blank line inside a fenced code block', () => {
    expect(renderMarkdown('```\nconst a = 1;\n\nconst b = 2;\n```')).toBe(
      '<pre><code>const a = 1;\n\nconst b = 2;</code></pre>',
    );
  });

  it('renders a bullet list', () => {
    expect(renderMarkdown('- one\n- two')).toBe('<ul><li>one</li><li>two</li></ul>');
  });
});
