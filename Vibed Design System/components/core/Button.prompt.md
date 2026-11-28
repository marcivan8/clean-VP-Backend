Vibed's action button — a sentence-case Geist label and a high-contrast light primary fill, following the landing page CTA.

```jsx
<Button variant="primary" onClick={generate}>Generate cut</Button>
<Button variant="glass" iconLeft={<Icon name="download" />}>Export</Button>
<Button variant="ghost" size="sm">Cancel</Button>
```

Variants: `primary` (light CTA fill — one per view), `glass` (blurred panel, for secondary toolbar actions), `ghost` (text-only), `danger` (destructive). Sizes `sm | md | lg`. Pass `full` to stretch, `iconLeft`/`iconRight` for Lucide glyphs.
