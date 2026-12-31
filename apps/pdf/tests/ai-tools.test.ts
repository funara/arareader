import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import {
  PDF_TOOLS,
  executePdfTool,
  remapOutlinePages,
  type PdfSkillDeps,
} from '../src/renderer/ai/tools'
import type { SearchIndex } from '../src/renderer/search'
import type { FormValueInput } from '../src/shared/ipc'

/** 1×1 PNG: what the canvas mock returns for a rasterized text box */
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

/** Two pages: "Hello World" and "foo bar foo" */
const INDEX: SearchIndex = [
  {
    text: 'Hello World',
    lower: 'hello world',
    items: [{ start: 0, end: 11, x: 0, y: 700, w: 110, h: 12 }],
  },
  {
    text: 'foo bar foo',
    lower: 'foo bar foo',
    items: [{ start: 0, end: 11, x: 0, y: 700, w: 110, h: 12 }],
  },
]

interface Widget {
  annotationType?: number
  subtype?: string
  fieldType?: string
  fieldName?: string
  fieldValue?: unknown
  buttonValue?: string
  readOnly?: boolean
  checkBox?: boolean
  radioButton?: boolean
  options?: { exportValue?: unknown; displayValue?: unknown }[]
}

function fakeDoc(
  pageTexts: string[],
  annotsByPage: Widget[][] = [],
  info: Record<string, unknown> = {},
): PDFDocumentProxy {
  return {
    numPages: pageTexts.length,
    getPage: async (n: number) => ({
      getTextContent: async () => ({ items: [{ str: pageTexts[n - 1], hasEOL: true }] }),
      getAnnotations: async () => annotsByPage[n - 1] ?? [],
      cleanup: () => {},
    }),
    getMetadata: async () => ({ info, metadata: null }),
  } as unknown as PDFDocumentProxy
}

/** One page whose lines are extractable text blocks (real transforms, so grouping works) */
function fakeTextDoc(lines: string[]): PDFDocumentProxy {
  return {
    numPages: 1,
    getPage: async () => ({
      getTextContent: async () => ({
        items: lines.map((line, i) => ({
          str: line,
          width: line.length * 5,
          height: 10,
          fontName: 'F1',
          transform: [10, 0, 0, 10, 72, 700 - i * 20],
        })),
        styles: { F1: { fontFamily: 'sans-serif' } },
      }),
      getViewport: () => ({ width: 612, height: 792 }),
      render: () => ({ promise: Promise.resolve() }),
      cleanup: () => {},
    }),
  } as unknown as PDFDocumentProxy
}

type MockedDeps = PdfSkillDeps & {
  addMarkup: Mock<PdfSkillDeps['addMarkup']>
  addNote: Mock<PdfSkillDeps['addNote']>
  applyContentEdit: Mock<PdfSkillDeps['applyContentEdit']>
  setDocumentMetadata: Mock<PdfSkillDeps['setDocumentMetadata']>
  writeOutline: Mock<PdfSkillDeps['writeOutline']>
}

function makeDeps(over: Partial<PdfSkillDeps> = {}): MockedDeps {
  const deps: PdfSkillDeps = {
    doc: () => fakeDoc(['Hello World', 'foo bar foo']),
    fileName: () => 'test.pdf',
    pageCount: () => 2,
    currentPage: () => 1,
    readOnly: () => false,
    outline: () => null,
    searchIndex: () => Promise.resolve(INDEX),
    isDeleted: () => false,
    gotoPage: vi.fn(() => true),
    addMarkup: vi.fn(),
    formEdits: () => new Map<string, FormValueInput>(),
    applyFormEdit: vi.fn(),
    rotatePage: vi.fn(),
    deletePage: vi.fn(() => true),
    pageGeom: () => ({ pw: 612, ph: 792, rot: 0 }),
    applyContentEdit: vi.fn(),
    addNote: vi.fn(),
    setDocumentMetadata: vi.fn(),
    writeOutline: vi.fn(async () => ({ ok: true as const })),
    ...over,
  }
  // SAFETY: the fixture itself always supplies these as vi.fn(); only their .mock is read
  return deps as MockedDeps
}

const call = (name: string, input: Record<string, unknown> = {}) => ({ id: 't1', name, input })

describe('PDF_TOOLS definitions', () => {
  it('declares unique names and object input schemas with required fields present', () => {
    const names = PDF_TOOLS.map((t) => t.name)
    expect(new Set(names).size).toBe(names.length)
    for (const tool of PDF_TOOLS) {
      expect(tool.description ?? tool.name).toBeTruthy()
      expect(tool.inputSchema.type).toBe('object')
      const props = tool.inputSchema.properties as Record<string, unknown>
      for (const req of (tool.inputSchema.required as string[] | undefined) ?? []) {
        expect(props).toHaveProperty(req)
      }
    }
  })

  it('every declared tool is handled by executePdfTool', async () => {
    // A tool falling into the default branch would return "Unknown tool"
    const deps = makeDeps({ doc: () => null, searchIndex: () => null })
    for (const tool of PDF_TOOLS) {
      const result = await executePdfTool(deps, call(tool.name, { page: 1, start: 1 }))
      expect(result.output).not.toContain('Unknown tool')
    }
  })
})

describe('asynchronous edit producer guard', () => {
  it('holds the edit lease until markup has committed and rejects work when busy', async () => {
    let finish!: (index: SearchIndex) => void
    const search = new Promise<SearchIndex>((resolve) => {
      finish = resolve
    })
    let active = 0
    const deps = makeDeps({
      searchIndex: () => search,
      beginEdit: () => {
        if (active) return null
        active++
        return () => {
          active--
        }
      },
    })
    const first = executePdfTool(deps, call('markup_text', { query: 'Hello' }))
    expect(active).toBe(1)
    const second = await executePdfTool(deps, call('add_note', { page: 1, text: 'note' }))
    expect(second.isError).toBe(true)
    expect(deps.addNote).not.toHaveBeenCalled()
    finish(INDEX)
    expect((await first).mutated).toBe(true)
    expect(deps.addMarkup).toHaveBeenCalledOnce()
    expect(active).toBe(0)
  })
})

describe('read_pages', () => {
  it('reads a page range with [Page N] markers', async () => {
    const result = await executePdfTool(makeDeps(), call('read_pages', { start: 1, end: 2 }))
    expect(result.isError).toBeUndefined()
    expect(result.output).toContain('[Page 1]')
    expect(result.output).toContain('Hello World')
    expect(result.output).toContain('[Page 2]')
    expect(result.output).toContain('foo bar foo')
  })

  it('rejects an out-of-range start page', async () => {
    const result = await executePdfTool(makeDeps(), call('read_pages', { start: 5 }))
    expect(result.isError).toBe(true)
    expect(result.output).toContain('Invalid page range')
  })

  it('errors when the document is not loaded', async () => {
    const result = await executePdfTool(
      makeDeps({ doc: () => null }),
      call('read_pages', { start: 1 }),
    )
    expect(result.isError).toBe(true)
  })
})

describe('search_text', () => {
  it('returns page numbers with context excerpts', async () => {
    const result = await executePdfTool(makeDeps(), call('search_text', { query: 'FOO' }))
    expect(result.isError).toBeUndefined()
    expect(result.output).toContain('Page 2')
    expect(result.output).toContain('foo bar foo')
  })

  it('rejects an empty query', async () => {
    const result = await executePdfTool(makeDeps(), call('search_text', { query: '  ' }))
    expect(result.isError).toBe(true)
  })

  it('reports no matches without erroring', async () => {
    const result = await executePdfTool(makeDeps(), call('search_text', { query: 'zzz' }))
    expect(result.output).toBe('No matches found')
  })
})

describe('goto_page', () => {
  it('scrolls to a valid page', async () => {
    const deps = makeDeps()
    const result = await executePdfTool(deps, call('goto_page', { page: 2 }))
    expect(result.isError).toBeUndefined()
    expect(deps.gotoPage).toHaveBeenCalledWith(2)
  })

  it('rejects out-of-range and deleted pages', async () => {
    const bad = await executePdfTool(makeDeps(), call('goto_page', { page: 3 }))
    expect(bad.isError).toBe(true)
    expect(bad.output).toContain('out of range')

    const deleted = await executePdfTool(
      makeDeps({ isDeleted: (i) => i === 0 }),
      call('goto_page', { page: 1 }),
    )
    expect(deleted.isError).toBe(true)
    expect(deleted.output).toContain('deleted')
  })
})

describe('readOnly gates the write tools', () => {
  it('refuses markup, form fills, page ops while the document is password-protected', async () => {
    const deps = makeDeps({ readOnly: () => true })
    for (const [name, input] of [
      ['markup_text', { query: 'Hello' }],
      ['fill_form_field', { name: 'name', value: 'A' }],
      ['rotate_page', { page: 1 }],
      ['delete_page', { page: 2 }],
      ['add_note', { text: 'note' }],
      ['edit_text_block', { find: 'Hello', replace: 'Bye' }],
      ['set_outline', { nodes: [{ title: 'Intro', page: 1 }] }],
      ['set_metadata', { title: 'T' }],
    ] as const) {
      const result = await executePdfTool(deps, call(name, { page: 1, ...input }))
      expect(result.isError, name).toBe(true)
      expect(result.output).toContain('password-protected')
    }
    // Listing stays available: it reads, it does not write
    const listed = await executePdfTool(
      makeDeps({ readOnly: () => true }),
      call('list_form_fields'),
    )
    expect(listed.isError).toBeUndefined()
  })

  /** Per-tool expectations: markup and the form tools read the document; rotate/delete act on
      the App state alone and legitimately work without it */
  it('writes without a loaded document behave per tool', async () => {
    const deps = makeDeps({ doc: () => null })
    const markup = await executePdfTool(
      makeDeps({ doc: () => null, searchIndex: () => null }),
      call('markup_text', { query: 'z' }),
    )
    expect(markup.isError).toBe(true)
    expect(markup.output).toContain('not ready')

    const filled = await executePdfTool(deps, call('fill_form_field', { name: 'x', value: 'y' }))
    expect(filled.isError).toBe(true)
    expect(filled.output).toContain('Unknown field')

    await executePdfTool(deps, call('rotate_page', { page: 1 }))
    expect(deps.rotatePage).toHaveBeenCalled()
    await executePdfTool(deps, call('delete_page', { page: 2 }))
    expect(deps.deletePage).toHaveBeenCalled()
  })
})

describe('list_form_fields', () => {
  const widgets = [
    [{ annotationType: 20, fieldName: 'name', fieldValue: 'Alice' }],
    [
      { annotationType: 20, fieldName: 'agree', checkBox: true, fieldValue: true },
      {
        annotationType: 20,
        fieldName: 'plan',
        radioButton: true,
        options: [{ exportValue: 'basic' }, { exportValue: 'pro' }],
      },
      { annotationType: 20, fieldName: 'locked', fieldValue: 'x', readOnly: true },
    ],
  ]

  it('lists every field with kind and value', async () => {
    const deps = makeDeps({ doc: () => fakeDoc(['Hello World', 'foo bar foo'], widgets) })
    const result = await executePdfTool(deps, call('list_form_fields'))
    expect(result.isError).toBeUndefined()
    const lines = result.output.split('\n')
    expect(lines[0]).toBe('- name (text) = "Alice"')
    expect(lines[1]).toBe('- agree (checkbox) = "true"')
    expect(lines[2]).toBe('- plan (radio) = ""')
    expect(lines[3]).toBe('- locked (text) = "x" [read-only]')
  })

  it('reports when the document has no fields', async () => {
    const deps = makeDeps()
    const result = await executePdfTool(deps, call('list_form_fields'))
    expect(result.output).toContain('no form fields')
  })
})

describe('fill_form_field', () => {
  const widgets = [
    [{ annotationType: 20, fieldName: 'name', fieldValue: '' }],
    [
      { annotationType: 20, fieldName: 'agree', checkBox: true, fieldValue: false },
      {
        annotationType: 20,
        fieldName: 'plan',
        radioButton: true,
        options: [{ exportValue: 'basic' }, { exportValue: 'pro' }],
      },
      { annotationType: 20, fieldName: 'locked', fieldValue: '', readOnly: true },
    ],
  ]

  it('fills a text field through applyFormEdit', async () => {
    const deps = makeDeps({ doc: () => fakeDoc(['Hello World', 'foo bar foo'], widgets) })
    const result = await executePdfTool(
      deps,
      call('fill_form_field', { name: 'name', value: 'Alice' }),
    )
    expect(result.isError).toBeUndefined()
    expect(deps.applyFormEdit).toHaveBeenCalledWith({ kind: 'text', name: 'name', value: 'Alice' })
  })

  it('maps checked values to the checkbox kind', async () => {
    const deps = makeDeps({ doc: () => fakeDoc(['Hello World', 'foo bar foo'], widgets) })
    const yes = await executePdfTool(
      deps,
      call('fill_form_field', { name: 'agree', value: 'true' }),
    )
    expect(deps.applyFormEdit).toHaveBeenCalledWith({
      kind: 'checkbox',
      name: 'agree',
      checked: true,
    })
    expect(yes.output).toContain('agree')

    await executePdfTool(deps, call('fill_form_field', { name: 'agree', value: 'false' }))
    expect(deps.applyFormEdit).toHaveBeenLastCalledWith({
      kind: 'checkbox',
      name: 'agree',
      checked: false,
    })
  })

  it('rejects a value that is not among the radio options', async () => {
    const deps = makeDeps({ doc: () => fakeDoc(['Hello World', 'foo bar foo'], widgets) })
    const result = await executePdfTool(
      deps,
      call('fill_form_field', { name: 'plan', value: 'gold' }),
    )
    expect(result.isError).toBe(true)
    expect(result.output).toContain('basic, pro')
  })

  it('rejects unknown fields and read-only fields', async () => {
    const deps = makeDeps({ doc: () => fakeDoc(['Hello World', 'foo bar foo'], widgets) })
    const unknown = await executePdfTool(
      deps,
      call('fill_form_field', { name: 'nope', value: 'x' }),
    )
    expect(unknown.isError).toBe(true)
    expect(unknown.output).toContain('Unknown field')
    expect(unknown.output).toContain('locked')

    // Field-level read-only: 'locked' refuses any fill even with a valid value
    const ro = await executePdfTool(deps, call('fill_form_field', { name: 'locked', value: 'x' }))
    expect(ro.isError).toBe(true)
    expect(ro.output).toContain('read-only')
  })
})

describe('rotate_page', () => {
  it('rotates clockwise by default and counter-clockwise on request', async () => {
    const deps = makeDeps()
    await executePdfTool(deps, call('rotate_page', { page: 2 }))
    expect(deps.rotatePage).toHaveBeenCalledWith(1, 90)

    await executePdfTool(deps, call('rotate_page', { page: 1, direction: 'ccw' }))
    expect(deps.rotatePage).toHaveBeenCalledWith(0, -90)
  })

  it('rejects out-of-range and deleted pages', async () => {
    const bad = await executePdfTool(makeDeps(), call('rotate_page', { page: 9 }))
    expect(bad.isError).toBe(true)
    expect(bad.output).toContain('out of range')

    const deleted = await executePdfTool(
      makeDeps({ isDeleted: (i) => i === 1 }),
      call('rotate_page', { page: 2 }),
    )
    expect(deleted.isError).toBe(true)
  })
})

describe('delete_page', () => {
  it('removes a page through the undoable helper', async () => {
    const deps = makeDeps()
    const result = await executePdfTool(deps, call('delete_page', { page: 2 }))
    expect(result.isError).toBeUndefined()
    expect(deps.deletePage).toHaveBeenCalledWith(1)
    expect(result.output).toContain('Removed page 2')
  })

  it('refuses to remove the last remaining page', async () => {
    const deps = makeDeps({ deletePage: () => false })
    const result = await executePdfTool(deps, call('delete_page', { page: 1 }))
    expect(result.isError).toBe(true)
    expect(result.output).toContain('one page has to remain')
  })
})

describe('markup_text', () => {
  it('marks every match of the query as the requested kind', async () => {
    const deps = makeDeps()
    const result = await executePdfTool(
      deps,
      call('markup_text', { query: 'foo', type: 'squiggly' }),
    )
    expect(result.isError).toBeUndefined()
    expect(deps.addMarkup).toHaveBeenCalledTimes(1)
    const [kind, pageIndex, rects] = deps.addMarkup.mock.calls[0]!
    expect(kind).toBe('squiggly')
    expect(pageIndex).toBe(1)
    // The interpolation floats: compare close to the item rectangle
    expect(rects).toHaveLength(2)
    const [a, b] = rects
    a.forEach((v, i) => expect(v).toBeCloseTo([0, 700, 30, 712][i]!))
    b.forEach((v, i) => expect(v).toBeCloseTo([80, 700, 110, 712][i]!))
    expect(result.output).toContain('Page 2: 2 marks (squiggly)')
  })

  it('marks one page and reports no matches otherwise', async () => {
    const deps = makeDeps()
    await executePdfTool(deps, call('markup_text', { query: 'foo', page: 2 }))
    const [kind, pageIndex] = deps.addMarkup.mock.calls[0]!
    expect(kind).toBe('highlight')
    expect(pageIndex).toBe(1)
    expect(deps.addMarkup.mock.calls[0]![2]).toHaveLength(2)

    const none = await executePdfTool(makeDeps(), call('markup_text', { query: 'zzz' }))
    expect(none.isError).toBe(true)
    // Locale-neutral assertion: the summary quotes the query in every language
    expect(none.output).toContain('"zzz"')
  })

  it('rejects an unknown markup kind and an empty query', async () => {
    const bad = await executePdfTool(makeDeps(), call('markup_text', { query: 'x', type: 'neon' }))
    expect(bad.isError).toBe(true)
    expect(bad.output).toContain('type must be one of')

    const empty = await executePdfTool(makeDeps(), call('markup_text', { query: '  ' }))
    expect(empty.isError).toBe(true)
  })
})

describe('get_outline / unknown tools', () => {
  it('renders the outline tree with indentation', async () => {
    const deps = makeDeps({
      outline: () => [
        { title: 'Chapter 1', items: [{ title: 'Section 1.1' }] },
        { title: 'Chapter 2' },
      ],
    })
    const result = await executePdfTool(deps, call('get_outline'))
    expect(result.output).toBe('Chapter 1\n  Section 1.1\nChapter 2')
  })

  it('reports when the document has no outline', async () => {
    const result = await executePdfTool(makeDeps(), call('get_outline'))
    expect(result.output).toContain('no outline')
  })

  it('errors on unknown tool names', async () => {
    const result = await executePdfTool(makeDeps(), call('nope'))
    expect(result.isError).toBe(true)
    expect(result.output).toContain('Unknown tool')
  })
})

describe('add_note', () => {
  it('anchors the note at the page top-right by default', async () => {
    const deps = makeDeps()
    const result = await executePdfTool(deps, call('add_note', { page: 1, text: '  Check this ' }))
    expect(result.isError).toBeUndefined()
    expect(result.mutated).toBe(true)
    expect(deps.addNote).toHaveBeenCalledWith(0, 'Check this', [612 - 48, 792 - 48])
    expect(result.output).toBe('Note added on page 1')
  })

  it('uses explicit coordinates and rejects empty text or a bad page', async () => {
    const deps = makeDeps()
    await executePdfTool(deps, call('add_note', { page: 2, text: 'x', x: 100, y: 200 }))
    expect(deps.addNote).toHaveBeenCalledWith(1, 'x', [100, 200])

    const empty = await executePdfTool(makeDeps(), call('add_note', { page: 1, text: '   ' }))
    expect(empty.isError).toBe(true)
    expect(empty.output).toContain('text must not be empty')

    const bad = await executePdfTool(makeDeps(), call('add_note', { page: 9, text: 'x' }))
    expect(bad.isError).toBe(true)
    expect(bad.output).toContain('out of range')

    const deleted = await executePdfTool(
      makeDeps({ isDeleted: (i) => i === 0 }),
      call('add_note', { page: 1, text: 'x' }),
    )
    expect(deleted.isError).toBe(true)
    expect(deleted.output).toContain('deleted')
  })
})

describe('edit_text_block', () => {
  /** jsdom has no canvas backend: enough of a 2d context for color sampling and text rasterization */
  const stubCanvas = () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
      this: HTMLCanvasElement,
    ) {
      return {
        fillStyle: '',
        font: '',
        textAlign: 'left',
        textBaseline: 'alphabetic',
        scale: () => {},
        measureText: (text: string) => ({ width: text.length * 5 }),
        fillRect: () => {},
        fillText: () => {},
        drawImage: () => {},
        getImageData: (_x: number, _y: number, w: number, h: number) =>
          ({
            data: new Uint8ClampedArray(Math.max(1, w * h * 4)).fill(255),
            width: w,
            height: h,
          }) as unknown as ImageData,
      } as unknown as CanvasRenderingContext2D
    })
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(
      `data:image/png;base64,${PNG}`,
    )
  }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('replaces the matching line through the additive content-edit pipeline', async () => {
    stubCanvas()
    const deps = makeDeps({ doc: () => fakeTextDoc(['Hello World', 'Second line']) })
    const result = await executePdfTool(
      deps,
      call('edit_text_block', { page: 1, find: 'hello', replace: 'Goodbye' }),
    )
    expect(result.isError).toBeUndefined()
    expect(result.mutated).toBe(true)
    expect(deps.applyContentEdit).toHaveBeenCalledTimes(1)
    const edit = deps.applyContentEdit.mock.calls[0]![0]
    if (edit.kind !== 'text') throw new Error('expected a text edit')
    // The original line's box is untouched: the patch hides it, the new bitmap sits on top
    expect(edit.id).toBe('t0-0')
    expect(edit.origRect).toEqual([70.5, 696, 128.5, 711.5])
    expect(edit.text).toBe('Goodbye')
    expect(edit.image).toBe(PNG)
    expect(result.output).toContain('replaced "Hello World" with "Goodbye"')
  })

  it('lists the page lines when no line contains the find string', async () => {
    const deps = makeDeps({ doc: () => fakeTextDoc(['Hello World', 'Second line']) })
    const result = await executePdfTool(
      deps,
      call('edit_text_block', { page: 1, find: 'nope', replace: 'x' }),
    )
    expect(result.isError).toBe(true)
    expect(result.output).toContain('- Hello World')
    expect(result.output).toContain('- Second line')
    expect(deps.applyContentEdit).not.toHaveBeenCalled()
  })

  it('says so when the page has no extractable text, and rejects bad arguments', async () => {
    const scanned = await executePdfTool(
      makeDeps(),
      call('edit_text_block', { page: 1, find: 'x', replace: 'y' }),
    )
    expect(scanned.isError).toBe(true)
    expect(scanned.output).toContain('no extractable text')

    const deps = makeDeps({ doc: () => fakeTextDoc(['Hello World']) })
    const noFind = await executePdfTool(
      deps,
      call('edit_text_block', { page: 1, find: '  ', replace: 'y' }),
    )
    expect(noFind.isError).toBe(true)
    const noReplace = await executePdfTool(
      deps,
      call('edit_text_block', { page: 1, find: 'Hello', replace: ' ' }),
    )
    expect(noReplace.isError).toBe(true)
    const noDoc = await executePdfTool(
      makeDeps({ doc: () => null }),
      call('edit_text_block', { page: 1, find: 'Hello', replace: 'y' }),
    )
    expect(noDoc.isError).toBe(true)
    expect(noDoc.output).toContain('not ready')
  })
})

describe('set_outline', () => {
  it('converts 1-based pages into page indices, recursively', async () => {
    const deps = makeDeps()
    const result = await executePdfTool(
      deps,
      call('set_outline', {
        nodes: [
          { title: ' Intro ', page: 1, children: [{ title: 'Details', page: 2 }] },
          { title: 'Appendix', page: 2 },
        ],
      }),
    )
    expect(result.isError).toBeUndefined()
    expect(result.mutated).toBe(true)
    expect(deps.writeOutline).toHaveBeenCalledWith([
      { title: 'Intro', pageIndex: 0, children: [{ title: 'Details', pageIndex: 1 }] },
      { title: 'Appendix', pageIndex: 1 },
    ])
    expect(result.output).toContain('3 outline entries')
  })

  /** `children: []` is how a model spells "this node has no children"; only the root must be non-empty */
  it('accepts an empty children list, which only the root list must reject', async () => {
    const deps = makeDeps()
    const result = await executePdfTool(
      deps,
      call('set_outline', { nodes: [{ title: 'Intro', page: 1, children: [] }] }),
    )
    expect(result.isError).toBeUndefined()
    expect(deps.writeOutline).toHaveBeenCalledWith([{ title: 'Intro', pageIndex: 0 }])
  })

  it('rejects empty, out-of-range and deleted-page trees without writing', async () => {
    const empty = await executePdfTool(makeDeps(), call('set_outline', { nodes: [] }))
    expect(empty.isError).toBe(true)
    expect(empty.output).toContain('must not be empty')

    const missing = await executePdfTool(makeDeps(), call('set_outline'))
    expect(missing.isError).toBe(true)

    const outOfRange = await executePdfTool(
      makeDeps(),
      call('set_outline', { nodes: [{ title: 'X', page: 5 }] }),
    )
    expect(outOfRange.isError).toBe(true)
    expect(outOfRange.output).toContain('out of range')

    const deleted = await executePdfTool(
      makeDeps({ isDeleted: (i) => i === 0 }),
      call('set_outline', { nodes: [{ title: 'X', page: 1 }] }),
    )
    expect(deleted.isError).toBe(true)
    expect(deleted.output).toContain('deleted')

    const noTitle = await executePdfTool(
      makeDeps(),
      call('set_outline', { nodes: [{ title: '  ', page: 1 }] }),
    )
    expect(noTitle.isError).toBe(true)
  })

  it('surfaces a write failure instead of throwing', async () => {
    const deps = makeDeps({
      writeOutline: vi.fn(async () => ({ ok: false as const, error: 'disk full' })),
    })
    const result = await executePdfTool(
      deps,
      call('set_outline', { nodes: [{ title: 'Intro', page: 1 }] }),
    )
    expect(result.isError).toBe(true)
    expect(result.output).toBe('disk full')
  })
})

describe('remapOutlinePages', () => {
  it('leaves the tree alone when nothing was deleted or reordered', () => {
    expect(
      remapOutlinePages(
        [{ title: 'A', pageIndex: 0, children: [{ title: 'B', pageIndex: 1 }] }],
        [0, 1, 2],
      ),
    ).toEqual([{ title: 'A', pageIndex: 0, children: [{ title: 'B', pageIndex: 1 }] }])
  })

  /** set_outline flushes the pending reorder/delete first, which renumbers the file */
  it('rebases indices onto the page order the save writes', () => {
    // Display order: page 3 first, then 1, then 2 → the file will be numbered 3,1,2
    expect(remapOutlinePages([{ title: 'C', pageIndex: 2 }], [2, 0, 1])).toEqual([
      { title: 'C', pageIndex: 0 },
    ])
    expect(remapOutlinePages([{ title: 'B', pageIndex: 1 }], [2, 0, 1])).toEqual([
      { title: 'B', pageIndex: 2 },
    ])
  })

  it('refuses a page the saved file will not have instead of shifting it', () => {
    const result = remapOutlinePages([{ title: 'Gone', pageIndex: 1 }], [0, 2])
    expect(typeof result).toBe('string')
    expect(result).toContain('Page 2')
    expect(result).toContain('Gone')
  })

  it('passes URI bookmarks through untouched', () => {
    expect(
      remapOutlinePages([{ title: 'Web', pageIndex: 0, uri: 'https://example.com' }], [2, 0]),
    ).toEqual([{ title: 'Web', pageIndex: 0, uri: 'https://example.com' }])
  })
})

describe('word_count', () => {
  it('counts non-empty words, non-space characters and pages', async () => {
    const result = await executePdfTool(makeDeps(), call('word_count'))
    expect(result.isError).toBeUndefined()
    // "Hello World" (2 words, 10 characters) + "foo bar foo" (3 words, 9 characters)
    expect(result.output).toBe('Words: 5, characters: 19, pages: 2')
  })

  it('handles an empty index and a missing one', async () => {
    const empty = await executePdfTool(
      makeDeps({ searchIndex: () => Promise.resolve([]) }),
      call('word_count'),
    )
    expect(empty.output).toBe('Words: 0, characters: 0, pages: 0')

    const none = await executePdfTool(makeDeps({ searchIndex: () => null }), call('word_count'))
    expect(none.isError).toBe(true)
  })
})

describe('get_metadata / set_metadata', () => {
  it('lists every field, showing (not set) for blank or absent ones', async () => {
    const deps = makeDeps({
      doc: () => fakeDoc(['x'], [], { Title: 'Report', Author: '   ', Producer: 'pdf-lib' }),
    })
    const result = await executePdfTool(deps, call('get_metadata'))
    expect(result.isError).toBeUndefined()
    expect(result.output).toContain('Title: Report')
    expect(result.output).toContain('Author: (not set)')
    expect(result.output).toContain('Producer: pdf-lib')
    expect(result.output).toContain('Keywords: (not set)')
    expect(result.output).toContain('Modified: (not set)')
  })

  it('errors when the document is not loaded', async () => {
    const result = await executePdfTool(makeDeps({ doc: () => null }), call('get_metadata'))
    expect(result.isError).toBe(true)
    expect(result.output).toContain('not ready')
  })

  it('merges only the provided fields into the pending metadata', async () => {
    const deps = makeDeps()
    const result = await executePdfTool(
      deps,
      call('set_metadata', { title: ' Report ', keywords: 'a,b' }),
    )
    expect(result.isError).toBeUndefined()
    expect(result.mutated).toBe(true)
    expect(deps.setDocumentMetadata).toHaveBeenCalledWith({ title: 'Report', keywords: 'a,b' })
    expect(result.output).toContain('title, keywords')
  })

  it('requires at least one field', async () => {
    const deps = makeDeps()
    const result = await executePdfTool(deps, call('set_metadata'))
    expect(result.isError).toBe(true)
    expect(result.output).toContain('at least one')
    expect(deps.setDocumentMetadata).not.toHaveBeenCalled()
  })
})

describe('Tahap 3 AI tool fixes', () => {
  it('overlays pending formEdits in list_form_fields', async () => {
    const doc = fakeDoc(
      ['Form'],
      [
        [
          {
            annotationType: 20,
            subtype: 'Widget',
            fieldType: 'Tx',
            fieldName: 'fullName',
            fieldValue: 'Old',
          },
          {
            annotationType: 20,
            subtype: 'Widget',
            fieldType: 'Btn',
            checkBox: true,
            fieldName: 'agree',
            fieldValue: false,
          },
        ],
      ],
    )
    const edits = new Map<string, FormValueInput>([
      ['fullName', { name: 'fullName', kind: 'text', value: 'New Name' }],
      ['agree', { name: 'agree', kind: 'checkbox', checked: true }],
    ])
    const result = await executePdfTool(
      makeDeps({ doc: () => doc, formEdits: () => edits }),
      call('list_form_fields'),
    )
    expect(result.output).toContain('fullName (text) = "New Name"')
    expect(result.output).toContain('agree (checkbox) = "true"')
  })

  it('reports Unchecked on checkbox=false and allows clearing text fields', async () => {
    const doc = fakeDoc(
      ['Form'],
      [
        [
          {
            annotationType: 20,
            subtype: 'Widget',
            fieldType: 'Btn',
            checkBox: true,
            fieldName: 'opt',
          },
          { annotationType: 20, subtype: 'Widget', fieldType: 'Tx', fieldName: 'note' },
        ],
      ],
    )
    const deps = makeDeps({ doc: () => doc })
    const uncheck = await executePdfTool(
      deps,
      call('fill_form_field', { name: 'opt', value: 'false' }),
    )
    expect(uncheck.output).toBe('Unchecked "opt"')

    const cleared = await executePdfTool(deps, call('fill_form_field', { name: 'note', value: '' }))
    expect(cleared.output).toBe('Cleared "note"')
    expect(cleared.isError).toBeUndefined()
  })

  it('rejects non-numeric end in read_pages and skips deleted pages', async () => {
    const deps = makeDeps({
      doc: () => fakeDoc(['Page one', 'Page two']),
      isDeleted: (i) => i === 0,
    })
    const bad = await executePdfTool(deps, call('read_pages', { start: 1, end: 'abc' }))
    expect(bad.isError).toBe(true)

    const ok = await executePdfTool(deps, call('read_pages', { start: 1, end: 2 }))
    expect(ok.output).not.toContain('[Page 1]')
    expect(ok.output).toContain('[Page 2]')
  })

  it('skips deleted pages and emits distinct snippets per match on the same page in search_text', async () => {
    const repeatedIndex: SearchIndex = [
      {
        text: 'ALPHA start marker ... middle filler ... ALPHA end marker',
        lower: 'alpha start marker ... middle filler ... alpha end marker',
        items: [{ start: 0, end: 59, x: 0, y: 700, w: 300, h: 12 }],
      },
      {
        text: 'alpha on deleted page',
        lower: 'alpha on deleted page',
        items: [{ start: 0, end: 21, x: 0, y: 700, w: 100, h: 12 }],
      },
    ]
    const result = await executePdfTool(
      makeDeps({
        searchIndex: () => Promise.resolve(repeatedIndex),
        isDeleted: (i) => i === 1,
      }),
      call('search_text', { query: 'alpha' }),
    )
    expect(result.output).not.toContain('Page 2')
    const lines = result.output.split('\n')
    expect(lines.length).toBeGreaterThanOrEqual(2)
    expect(lines[0]).toContain('ALPHA start marker')
    expect(lines[1]).toContain('ALPHA end marker')
  })
})
