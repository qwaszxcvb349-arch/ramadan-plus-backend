# The fiqh corpus: what is available, and what its licence means

Written before any of it is ingested, so the decision is made on the licence rather than on
convenience afterwards.

## The source: OpenITI

[OpenITI](https://openiti.org/) is a machine-readable corpus of premodern Islamicate texts built by
the Aga Khan University, the University of Vienna, Leipzig University and the University of Maryland,
funded by the European Research Council (KITAB) and the Qatar National Library. Release **2025.1.9**
is published on GitHub (`OpenITI/RELEASE`) and on Zenodo (record 17767721).

- **Licence: CC BY-NC-SA 4.0** (Attribution, NonCommercial, ShareAlike), confirmed on the Zenodo
  record for that release.
- **Size of the release**: 14,107 text versions, with a metadata table that carries the author, the
  book, the editor, the token count and the path of every one.
- **What we would take**: a fiqh subset, not the whole corpus. The four schools' major works are
  there, with the token counts the metadata reports:

| school | works | tokens |
| --- | --- | --- |
| Hanafi | بدائع الصنائع للكاساني · رد المحتار (حاشية ابن عابدين) · الفتاوى الهندية · تبيين الحقائق | 1.45M · 2.4M · 1.72M · 0.9M |
| Maliki | مواهب الجليل للحطاب · المقدمات الممهدات لابن رشد الجد · الاستذكار لابن عبد البر | 1.46M · 0.41M · 1.14M |
| Shafi'i | نهاية المحتاج للرملي · الشرح الكبير للرافعي | 1.0M · 0.83M |
| Hanbali | كشاف القناع للبهوتي · الروض المربع | 1.1M · 0.15M |
| comparative | بداية المجتهد لابن رشد الحفيد | 0.31M |

`بداية المجتهد` is the important one for this product: it is organised around "where the schools
differ", and it names the positions as it goes. Checked directly in the downloaded text (2.9 MB,
1.64M characters): it states, for example, «قول مالك والشافعي والأكثر… والثاني قول أبي حنيفة
وأصحابه», which is exactly the shape the assistant is now supposed to report.

## What the licence obliges us to do

1. **Attribution.** Every fiqh passage the app shows carries the author and the book, and the corpus
   notice names OpenITI and the KITAB project. The `credit` object already on every grounded source is
   where this goes, so nothing new is invented for it.
2. **NonCommercial.** The app is free, with no ads and no payments, so it is inside the licence today.
   **If this app ever earns money - ads, a paid tier, a sponsorship - the fiqh corpus has to be
   replaced or licensed commercially.** That is a real constraint on a future decision, and it is
   written here so it cannot be discovered later.
3. **ShareAlike.** The corpus files we keep in the repository stay under CC BY-NC-SA 4.0, with the
   notice and the attribution alongside them. The API serves attributed excerpts of those files; we do
   not relicense the text, we do not claim it, and we do not mix it into a differently-licensed
   derivative.

## What this does not settle

How many of the twelve questions become answerable is a measurement, not a promise: it needs the
fiqh subset ingested and retrieval run over it, with the same twelve questions. That number goes in
`docs/PROOF_STATUS.md` when it exists, and not before.

## Sequencing

The prompt change (report attributed positions instead of refusing) and the corpus have to land
together. A prompt that says "give the four schools' positions" while the only sources are hadith
invites the model to attribute a position to a school from its own memory, which is the exact failure
the attribution rule exists to prevent.
