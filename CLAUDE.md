# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Glotter is a Next.js-based translation management system built to replace OneSky functionality. It provides a web interface for managing multi-language translations with inline editing, real-time updates, and a Supabase backend. The UI features a modern 2025 SaaS aesthetic with clean design, minimal borders, and refined interactions inspired by Linear, Vercel, and Notion.

## Development Commands

### Running the Application
```bash
npm run dev          # Start development server with Turbopack
npm run build        # Build for production with Turbopack
npm start            # Start production server
npm run lint         # Run ESLint
```

### Environment Setup
Before running the app, copy `env.example` to `.env.local` and add your Supabase credentials:
```bash
cp env.example .env.local
```

Required environment variables:
- `NEXT_PUBLIC_SUPABASE_URL` - Your Supabase project URL
- `NEXT_PUBLIC_SUPABASE_ANON_KEY` - Your Supabase anonymous key

## Architecture

### Tech Stack
- **Next.js 15** with App Router and React Server Components
- **TypeScript** with strict mode enabled
- **Supabase** for backend and database (PostgreSQL)
- **TanStack Table** for the grid's column and row model
- **TanStack Virtual** for rendering only the visible rows on large pages
- **Tailwind CSS 4** for styling

### Key Architecture Patterns

**Data Flow:**
```
User Action → Component State → Supabase API → Database → Optimistic UI Update
```

**Translation Grid Pattern:**
The core of the app is a grid where:
- Translation keys are displayed as rows
- Languages are displayed as columns
- Each cell is editable inline (click → edit → Enter to save, Escape to cancel)
- Missing translations are highlighted in red
- Changes are immediately saved to Supabase with optimistic UI updates

**Database Query Strategy:**
- Uses a single embedded query to fetch translation keys with their translations (`lib/translationGrid.ts`)
- The first page returns the exact key count; the remaining pages load in parallel with a small concurrency limit
- Only visible languages are fetched. Showing another column fetches just that language and merges it in; hiding one makes no request
- Data is transformed client-side into a grid structure (TranslationRow type)

### Important Code Locations

**Core Data Layer (lib/):**
- `lib/supabase.ts` - Supabase client initialization and TypeScript type definitions for database schema
- `lib/translationGrid.ts` - Paged grid fetch shared by the dashboard and the export API
- `lib/gridData.ts` - Pure updates to the loaded grid (add/remove columns, save a cell, add a key, search and filter)
- `lib/translations.ts` - All database query functions (getTranslationsGrid, updateTranslation, createTranslation, getProjects, getProjectLanguages)

**Main Components:**
- `app/page.tsx` - Main application page with project selector, search/filter UI, and state management
- `components/TranslationGrid.tsx` - Interactive grid: editing and selection state, pagination, virtual scrolling, bulk and AI dialogs
- `components/TranslationGridRow.tsx` - One memoized row with its cells and inline editor
- `components/AllLanguagesPanel.tsx` - Side panel that edits one key in every language, read from the database

### Database Schema

The app expects these Supabase tables:

1. **projects** - Project definitions (id, name)
2. **project_languages** - Languages per project (id, project_id, language_code, language_name, is_active)
3. **translation_keys** - Translation keys per project (id, project_id, key)
4. **translations** - Actual translation values (id, key_id, project_language_id, value)

See README.md lines 116-159 for full schema SQL.

### State Management

**app/dashboard/page.tsx manages:**
- Selected project
- All loaded rows and language columns (`GridData`); the grid component keeps no copy
- Search query and filter mode (all/missing/complete)
- Filtered translations derived from main data + filters

**components/TranslationGrid.tsx manages:**
- Editing cell and row selection, both tracked by key id
- Pagination state (current page, page size); resets when `viewKey` changes

### Performance Considerations

- Pagination is implemented with default 50 items per page (adjustable to 25/50/100/200)
- Search and filtering happen client-side (full dataset is fetched once)
- For projects with 5000+ keys, consider implementing server-side pagination or virtual scrolling
- Rows are memoized, and pages above 100 rows render only the rows near the viewport
- Search uses `useDeferredValue`, so typing does not wait for the grid

### Translation Editing Workflow

1. User clicks a cell → Component enters edit mode with current value
2. User types changes in textarea
3. User presses Enter or leaves the cell → `handleSave()` is called; an unchanged value closes the editor without saving
4. Check if translation exists:
   - If `translation_id` exists → call `updateTranslation()`
   - If no `translation_id` → call `createTranslation()`
5. Report the saved value to the dashboard via `onTranslationSaved`
6. Grid re-renders with new value

### Implemented Features

✅ Translation grid with inline editing
✅ Modern custom project selector dropdown (button + menu pattern)
✅ Search functionality (searches both keys and values)
✅ Filter modes (all/missing/complete translations)
✅ Pagination with custom page size selector
✅ Real-time database updates via Supabase
✅ Missing translation indicators (amber badges)
✅ Type-safe database queries
✅ Row selection with checkboxes
✅ Bulk actions toolbar (export, delete)
✅ Column visibility controls
✅ Export functionality (individual languages or all languages as JSON)
✅ Modern SaaS UI with minimal borders and refined interactions
✅ Sticky table header and first column (checkbox + key)
✅ Hover actions (edit/copy icons appear on row hover)
✅ Read-only v1 API (`/api/v1/projects`, `/languages`, `/export`) with project-scoped API keys

### Not Yet Implemented

The following features are mentioned in the PRD but not yet built:

- **Add New Translation Key** - Button exists but not functional (needs AI translation integration with OpenAI)
- **Data Import** - No UI for importing existing translation data
- **Authentication** - No user login or project permissions (relies on Supabase RLS if configured)
- **Bulk Delete API Integration** - Bulk delete updates local state but doesn't call Supabase API yet (marked with TODO)

When implementing new features, prioritize completing these MVP features before adding new functionality.

## Design System & UI Patterns

### Modern SaaS Aesthetic (2025)
The UI follows a clean, minimal design inspired by Linear, Vercel, and Notion:
- **No heavy gridlines** - use subtle dividers (`divide-y divide-gray-100`)
- **Minimal borders** - `border-gray-200` with `hover:border-gray-300`
- **Generous whitespace** - `py-3 px-4` cell padding, `h-14` row height
- **Refined typography** - `tracking-tight` for headings, `text-gray-700` for content
- **Smooth transitions** - `transition-all duration-150 ease-out`
- **Hover elevation** - `hover:bg-gray-50 hover:shadow-sm` for interactive rows
- **Custom dropdowns** - All selects use button + menu pattern (no native `<select>`)
- **Amber badges** - Missing translations use `bg-amber-50 text-amber-600`

### Custom Dropdown Pattern
All dropdowns follow this pattern (project selector, page size, columns, export):
```tsx
<button onClick={() => setShowMenu(!showMenu)}>
  <span>Selected Value</span>
  <ChevronIcon />
</button>

{showMenu && (
  <>
    <div className="fixed inset-0 z-30" onClick={() => setShowMenu(false)} />
    <div className="absolute ... bg-white rounded-lg shadow-lg border z-40">
      {options.map(option => (
        <button className={option.selected ? 'bg-blue-50 text-blue-700' : 'hover:bg-gray-50'}>
          {option.label}
        </button>
      ))}
    </div>
  </>
)}
```

### Color Tokens (app/globals.css)
- `--color-primary: #2b6cb0` (primary actions, focus rings)
- `--color-success: #10b981` (complete filter)
- `--color-warning: #f59e0b` (missing badges)
- `--color-danger: #ef4444` (delete actions)
- `--color-surface: #f8fafc` (page background)
- `--color-muted: #64748b` (secondary text)

## Common Development Patterns

### Adding a New Database Query

1. Add TypeScript types to `lib/supabase.ts` if needed
2. Create query function in `lib/translations.ts`
3. Use async/await with try/catch in components
4. Handle errors gracefully with user-friendly messages

### Creating New UI Components

- Use TypeScript with explicit prop types
- Follow the modern SaaS aesthetic (see Design System above)
- Use 'use client' directive for interactive components
- Implement loading and error states
- Use custom dropdowns instead of native `<select>` elements

### Modifying the Translation Grid

When adding features:
- Props passed to `TranslationGrid` and `TranslationGridRow` must keep their identity between renders (`useCallback`/`useMemo`), or every row re-renders
- Do not render cells through `flexRender`: it mounts the cell function as a component, so a rebuilt column remounts every cell and discards text being typed
- Identify rows by `key_id`, never by index: rows move when filters, columns or keys change
- Change row data only through the dashboard's `GridData`, so search and filters see the edit

## TypeScript Configuration

- Path alias `@/*` maps to project root
- Strict mode enabled
- Target ES2017
- Module resolution: bundler (Next.js specific)
