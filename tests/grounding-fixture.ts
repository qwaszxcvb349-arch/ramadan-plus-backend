import { env } from "cloudflare:test";
import { HADITH_NOTICE, QURAN_NOTICE, indexText, normalizeArabic } from "../src/lib/grounding";

/**
 * A few real rows copied out of corpus/, so tests can compare a served reference byte for byte
 * with what the source published. The real corpus is written by scripts/ingest-corpus.mjs.
 */

export const QURAN_2_183 = "يَٰٓأَيُّهَا ٱلَّذِينَ ءَامَنُوا۟ كُتِبَ عَلَيْكُمُ ٱلصِّيَامُ كَمَا كُتِبَ عَلَى ٱلَّذِينَ مِن قَبْلِكُمْ لَعَلَّكُمْ تَتَّقُونَ";

export const QURAN_2_184 = "أَيَّامًا مَّعْدُودَٰتٍ فَمَن كَانَ مِنكُم مَّرِيضًا أَوْ عَلَىٰ سَفَرٍ فَعِدَّةٌ مِّنْ أَيَّامٍ أُخَرَ وَعَلَى ٱلَّذِينَ يُطِيقُونَهُۥ فِدْيَةٌ طَعَامُ مِسْكِينٍ فَمَن تَطَوَّعَ خَيْرًا فَهُوَ خَيْرٌ لَّهُۥ وَأَن تَصُومُوا۟ خَيْرٌ لَّكُمْ إِن كُنتُمْ تَعْلَمُونَ";

export const HADITH_65272 = "عن البراء رضي الله عنه قال: \"كان أصحاب محمد صلى الله عليه وسلم إذا كان الرجل صائمًا فحضر الإفطار فنام قبل أن يفطر لم يأكل ليلته ولا يومه حتى يمسي، وإن قيس بن صِرْمة الأنصاري كان صائمًا، فلما حضر الإفطار أتى امرأته، فقال لها: أعندك طعام؟ قالت: لا، ولكن أنطلق فأطلب لك. وكان يومه يعمل، فغلبته عيناه، فجاءته امرأته، فلما رأته قالت: خيبة لك. فلما انتصف النهار غشي عليه، فذُكر ذلك للنبي صلى الله عليه وسلم فنزلت هذه الآية: {أحل لكم ليلة الصيام الرفث إلى نسائكم} [البقرة: 187] ففرحوا بها فرحًا شديدًا، ونزلت: {وكلوا واشربوا حتى يتبين لكم الخيط الأبيض من الخيط الأسود} [البقرة: 187]\".";

export const HADITH_65272_EXPLANATION = "كان الصحابة رضي الله عنهم في في أول ما افتُرِضَ الصيام إذا نام أحدهم قبل أن يُفطر، لا يأكل في هذه الليلة ولا في اليوم التالي إلى الغروب، وإن قيس بن صِرْمة الأنصاري رضي الله عنه كان صائمًا، فلما جاء وقت الإفطار سأل امرأته إن كان عندهم طعام، فأخبرته أنها لا طعام عندها، وقالت: ولكن أذهب فأحضر طعامًا، وكان يعمل في أرضه يومه كله، فغلبه النعاس فنام، فلما رأته امرأته نائمًا قالت له: خيبةً لك، أي خسرانًا، فأصبح صائمًا، ولما انتصف النهار أغمي عليه، فذُكر ذلك للنبي صلى الله عليه وسلم فنزلت هذه الآية: {أحل لكم ليلة الصيام الرفث إلى نسائكم} أي: أحل لكم الليلة التي تصبحون منها صائمين الرفث وهو الجماع، ولما صار الجماع هنا حلالا بعد أن كان حرامًا كان الأكل والشرب بطريق الأولى، فلذلك فرحوا بنزولها وفهموا منها الرخصة، ونزلت: {وكلوا واشربوا حتى يتبين لكم الخيط الأبيض من الخيط الأسود} أي كلوا واشربوا جميع الليل حتى يتبين لكم بياض الصبح من سواد الليل، فجاءت الرخصة بالأكل والجماع في ليلة الصيام بعد أن كان محرمًا.";

export const QURAN_FIXTURES = [
  { id: "q:2:183", surah: 2, ayah: 183, surah_name: "البقرة", text: QURAN_2_183 },
  { id: "q:2:184", surah: 2, ayah: 184, surah_name: "البقرة", text: QURAN_2_184 },
];

/** The hadith that answers «ما حكم من أفطر ناسيًا؟»: its text says «نسي», not «ناسيًا». */
export const HADITH_4525 = "عَنْ أَبِي هُرَيْرَةَ رَضِيَ اللهُ عَنْهُ قَالَ: قَالَ رَسُولُ اللهِ صَلَّى اللهُ عَلَيْهِ وَسَلَّمَ: «مَنْ نَسِيَ وَهُوَ صَائِمٌ، فَأَكَلَ أَوْ شَرِبَ، فَلْيُتِمَّ صَوْمَهُ، فَإِنَّمَا أَطْعَمَهُ اللهُ وَسَقَاهُ».";

export const HADITH_4525_EXPLANATION = "بَيَّنَ النبيُّ صلى الله عليه وسلم أنَّ مَن أَكَلَ أو شرب ناسيًا وهو في صوم فريضة أو تطوّع فلْيُتمّ صومَه ولا يُفطر؛ لأنه لم يَتَقَصَّد الفطر، وإنما هو رِزْقٌ ساقَه الله إليه وأطعمه وسَقَاه.";

export const HADITH_FIXTURES = [
  {
    id: "h:65272",
    hadeeth_enc_id: "65272",
    collection: "صحيح البخاري",
    number: "1915",
    grade: "صحيح",
    attribution: "رواه البخاري",
    text: HADITH_65272,
    explanation: HADITH_65272_EXPLANATION,
  },
  {
    id: "h:4525",
    hadeeth_enc_id: "4525",
    collection: "صحيح البخاري",
    number: "1933",
    grade: "صحيح",
    attribution: "متفق عليه",
    text: HADITH_4525,
    explanation: HADITH_4525_EXPLANATION,
  },
];

/** Replaces the corpus tables with the fixtures. Safe to call from more than one test file. */
export async function seedGrounding(): Promise<void> {
  await env.DB.prepare("DELETE FROM grounding_search").run();
  await env.DB.prepare("DELETE FROM grounding_quran").run();
  await env.DB.prepare("DELETE FROM grounding_hadith").run();

  for (const ayah of QURAN_FIXTURES) {
    await env.DB.prepare(
      `INSERT INTO grounding_quran (id, surah, ayah, surah_name, text, search_text, source, source_url, notice)
       VALUES (?, ?, ?, ?, ?, ?, 'Tanzil Project', 'https://tanzil.net', ?)`,
    )
      .bind(ayah.id, ayah.surah, ayah.ayah, ayah.surah_name, ayah.text, indexText(ayah.text), QURAN_NOTICE)
      .run();
    await env.DB.prepare("INSERT INTO grounding_search (doc, kind, body) VALUES (?, 'quran', ?)")
      .bind(ayah.id, indexText(ayah.text))
      .run();
  }

  for (const hadith of HADITH_FIXTURES) {
    const body = indexText(`${hadith.text} ${hadith.explanation}`);
    await env.DB.prepare(
      `INSERT INTO grounding_hadith (id, hadeeth_enc_id, collection, number, grade, attribution, text, explanation,
                                     search_text, reference, source, source_url, notice)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', 'HadeethEnc.com', 'https://hadeethenc.com', ?)`,
    )
      .bind(
        hadith.id,
        hadith.hadeeth_enc_id,
        hadith.collection,
        hadith.number,
        hadith.grade,
        hadith.attribution,
        hadith.text,
        hadith.explanation,
        body,
        HADITH_NOTICE,
      )
      .run();
    await env.DB.prepare("INSERT INTO grounding_search (doc, kind, body) VALUES (?, 'hadith', ?)")
      .bind(hadith.id, body)
      .run();
  }
}

/** The verse as the model is expected to quote it: unvocalised, as people write. */
export const QURAN_2_183_PLAIN = normalizeArabic(QURAN_2_183);
