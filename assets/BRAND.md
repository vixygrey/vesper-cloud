# Wychhollow identity

**A hidden hollow for mail, photos, git, and DNS.** Think of a woodcut from an old herbal: plum ink, gnarled lilac boughs, a ring of rose mushrooms, a few will-o'-the-wisps, and one bat keeping watch. Keep the atmosphere quiet and a little uneasy. The artwork can be ornate; the operations cannot.

- `wychhollow-masthead.svg` is the editable artwork. Render it with `rsvg-convert assets/wychhollow-masthead.svg -o assets/wychhollow-social.png` with Noto Serif installed. The 1280 × 640 PNG is shared by the README and the GitHub social preview.
- `wychhollow.svg` is the small mark. Use it where the woodcut would lose detail.
- The GitHub description and every host surface lead with 🍄. Notification tags stay 🍄 `mushroom` (done), ❓ (needs input), and 🦇 `bat` (failed).

## Names

| Thing | Name |
| --- | --- |
| Project, repository, stacks, SSM prefix | `wychhollow`, `WychHollow*`, `/wychhollow/*` |
| NixOS host and Rust binary | `wych` (`wych secrets`, `wych digest`, `wych motd`) |
| Display name in prose | Wychhollow, or "the hollow" once the name is established |

## Voice

Wychhollow speaks like a field guide to a haunted wood: calm, precise, a little dry, never campy. Folklore belongs in artwork, headings, introductions, and the occasional closing line. It does not belong in instructions.

- Use the hollow, wards, thresholds, lanterns, roots, and the things that move after dark sparingly. One image per paragraph is plenty.
- Name every technical thing literally: **WireGuard**, **security group**, **SSM parameter**, **backup**, **restore**, **rollback**, **deploy**. A closed port is a closed port, not a sealed door.
- Failures, alerts, runbooks, error pages, logs, and machine-readable output stay plain. State what happened and what is safe to do next. Nobody restores a backup at 3 a.m. through a metaphor.
- Never use the theme to soften a limit or a risk. Say plainly what the hollow cannot protect.
- Do not imply that a planned feature is already running.

| Instead of | Write |
| --- | --- |
| The wards have fallen! 🦇 | `wych: nightly backup failed (exit 1)` |
| Summon a restore spell | Restore from the latest `rustic` snapshot |
| A self-hosted cloud solution | A hidden hollow for mail, photos, git, and DNS |

## Palette

Artwork uses the plum woodcut colors below, which match briarcrypt. Everything the host renders (MOTD, error pages, Miniflux, the git welcome page) takes its colors from the pinned Dracula-Sakura `theme/palette.json` instead, and `nix/` never hard-codes hex values.

| Role | Color | Use in artwork |
| --- | --- | --- |
| Night | `#1D1322` | Canvas |
| Hollow | `#29192E` | Medallion |
| Bark | `#BD92C6` | Boughs, roots, rules |
| Frame | `#946D9B` | Borders and dotted rings |
| Lilac | `#D5A2DC` | Bat and medallion edge |
| Cap | `#F1AFC7` | Mushrooms and the diamond |
| Bone | `#F3D9EB` | Title, stems, spots |
| Wisp | `#F4CF96` | Will-o'-the-wisps |

Never use color as the only indicator of a state or severity.
