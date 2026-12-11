export interface Deed {
  id: string;
  title_ar: string;
  description_ar: string;
}

/** A deed from the catalogue that was replaced: kept so old rows can still be read. */
export interface RetiredDeed extends Deed {
  /**
   * The same act under a new id, or null when the live catalogue has no counterpart.
   * This is deliberately narrow: it never means "a similar deed".
   */
  successor_id: string | null;
  /** Why the successor was asserted, in the words used when the mapping was decided. */
  successor_reason: string | null;
}

/** What a deed id resolves to, live or retired, as the API renders it. */
export interface DeedEntry extends Deed {
  retired: boolean;
  successor_id: string | null;
}

/**
 * The live catalogue: 45 daily deeds, ids `deed-NN`. The words are the plan's own, byte for
 * byte; tests/deeds.test.ts hashes them so a stray edit cannot pass. Titles describe an action
 * only; no hadith text and no reward claims are invented here. Points are fixed by the points
 * engine, not by this list.
 */
export const LIVE_DEEDS: Deed[] = [
  { id: "deed-01", title_ar: "قراءة صفحة من القرآن", description_ar: "اقرأ صفحة كاملة بترتيل، ولو على مهل." },
  { id: "deed-02", title_ar: "الاستغفار مئة مرة", description_ar: "عدّها على السبحة أو بأصابعك في أي وقت من اليوم." },
  { id: "deed-03", title_ar: "الصلاة على النبي ﷺ مئة مرة", description_ar: "اجعلها بين الظهر والعصر أو في طريقك." },
  { id: "deed-04", title_ar: "الدعاء للوالدين", description_ar: "ادعُ لهما بما تحب أن يُدعى لك به." },
  { id: "deed-05", title_ar: "مكالمة قريب", description_ar: "اتصل بقريب لم تسأل عنه منذ أسبوع أو أكثر." },
  { id: "deed-06", title_ar: "صدقة اليوم", description_ar: "أي مبلغ، ولو كان صغيرًا، أخرجه اليوم." },
  { id: "deed-07", title_ar: "إفطار صائم", description_ar: "أرسل إفطارًا أو ساهم فيه." },
  { id: "deed-08", title_ar: "سقاية ماء", description_ar: "اسقِ من حولك ماءً باردًا." },
  { id: "deed-09", title_ar: "إماطة الأذى", description_ar: "أزل شيئًا يؤذي المارة عن طريقك." },
  { id: "deed-10", title_ar: "مساعدة محتاج", description_ar: "اسأل جارًا أو زميلًا هل يحتاج شيئًا اليوم." },
  { id: "deed-11", title_ar: "زيارة مريض", description_ar: "زُر مريضًا تعرفه، أو اسأل عنه." },
  { id: "deed-12", title_ar: "صلاة الضحى", description_ar: "ركعتان بعد شروق الشمس." },
  { id: "deed-13", title_ar: "قيام الليل", description_ar: "ركعتان قبل الفجر." },
  { id: "deed-14", title_ar: "قراءة حزب من القرآن", description_ar: "ورد ثابت لا تتركه اليوم." },
  { id: "deed-15", title_ar: "حفظ آية جديدة", description_ar: "احفظ آية وردّدها في صلاتك." },
  { id: "deed-16", title_ar: "تعليم طفل آية", description_ar: "علّم طفلًا آية واحدة بمعناها." },
  { id: "deed-17", title_ar: "صلاة الوتر", description_ar: "لا تتركها الليلة." },
  { id: "deed-18", title_ar: "السنن الرواتب", description_ar: "صلِّ السنن قبل الفرائض وبعدها." },
  { id: "deed-19", title_ar: "أذكار الصباح", description_ar: "اقرأها كاملة بعد الفجر." },
  { id: "deed-20", title_ar: "أذكار المساء", description_ar: "اقرأها كاملة بعد العصر." },
  { id: "deed-21", title_ar: "الصمت عن الغيبة", description_ar: "لا تذكر أحدًا اليوم بما يكره." },
  { id: "deed-22", title_ar: "كف اللسان", description_ar: "لا تجادل ولا ترفع صوتك اليوم." },
  { id: "deed-23", title_ar: "إصلاح بين متخاصمين", description_ar: "قرّب بين اثنين بينهما شيء." },
  { id: "deed-24", title_ar: "إفشاء السلام", description_ar: "ابدأ بالسلام على من لقيت." },
  { id: "deed-25", title_ar: "السؤال عن جار", description_ar: "اطرق باب جارك واسأل عنه." },
  { id: "deed-26", title_ar: "إهداء طعام", description_ar: "أهدِ طبقًا لجار أو زميل." },
  { id: "deed-27", title_ar: "تحضير الإفطار لأهل بيتك", description_ar: "حضّر إفطار أهلك بنفسك." },
  { id: "deed-28", title_ar: "خدمة في البيت", description_ar: "تولَّ عملًا في البيت بلا أن يُطلب منك." },
  { id: "deed-29", title_ar: "بر الوالدين", description_ar: "خدمة أو زيارة أو كلمة طيبة لهما." },
  { id: "deed-30", title_ar: "الدعاء للمسلمين", description_ar: "ادعُ لمن لا تعرفه من المسلمين." },
  { id: "deed-31", title_ar: "تدبر آية", description_ar: "اقرأ تفسير آية واحدة وافهم معناها." },
  { id: "deed-32", title_ar: "التفكر في خلق الله", description_ar: "تأمل صفحة من السماء دقيقة بقلب حاضر." },
  { id: "deed-33", title_ar: "ترك معصية تعرفها", description_ar: "ابتعد اليوم عن ذنب تعرفه في نفسك." },
  { id: "deed-34", title_ar: "ساعة بلا هاتف", description_ar: "اترك هاتفك ساعة كاملة واقضها فيما ينفع." },
  { id: "deed-35", title_ar: "المشي إلى المسجد", description_ar: "امشِ إلى صلاة واحدة على الأقل." },
  { id: "deed-36", title_ar: "صلاة في جماعة", description_ar: "صلِّ فرضًا في المسجد إن أمكن." },
  { id: "deed-37", title_ar: "جلسة استغفار", description_ar: "دقيقتان بينك وبين نفسك، تستغفر وتتوب." },
  { id: "deed-38", title_ar: "شكر نعمة", description_ar: "اكتب ثلاث نعم أنعم الله بها عليك." },
  { id: "deed-39", title_ar: "دعاء عند الإفطار", description_ar: "لا تدع إفطارك يمر بلا دعاء." },
  { id: "deed-40", title_ar: "إطعام جائع", description_ar: "ابحث اليوم عن محتاج حقيقي وأطعمه." },
  { id: "deed-41", title_ar: "دعم يتيم", description_ar: "تبرع أو ساهم في كفالة يتيم." },
  { id: "deed-42", title_ar: "نصرة مظلوم", description_ar: "كلمة حق أو مساعدة عملية لمن يُظلم." },
  { id: "deed-43", title_ar: "السؤال عن صديق غائب", description_ar: "اسأل عن صديق لم تره منذ مدة." },
  { id: "deed-44", title_ar: "إكرام ضيف", description_ar: "ادعُ أحدًا إلى إفطارك." },
  { id: "deed-45", title_ar: "الدعاء عند السحر", description_ar: "قم قبل الفجر بدقائق وادعُ بما تريد." },
];

/**
 * The catalogue this replaces, ids `deed_NN`. Nothing new is ever assigned from here. It is kept
 * because rows written before the change still point at these ids, and the words a person was
 * given are the words they should keep seeing.
 */
export const RETIRED_DEEDS: RetiredDeed[] = [
  { id: "deed_01", title_ar: "قراءة صفحة من القرآن", description_ar: "صفحة واحدة على الأقل بترتيل وتدبر.", successor_id: "deed-01", successor_reason: "Same title in the live catalogue: one act, only the id format changed." },
  { id: "deed_02", title_ar: "أذكار الصباح", description_ar: "أذكار الصباح كاملة في وقتها.", successor_id: "deed-19", successor_reason: "Same title in the live catalogue: one act, only the id format changed." },
  { id: "deed_03", title_ar: "أذكار المساء", description_ar: "أذكار المساء كاملة في وقتها.", successor_id: "deed-20", successor_reason: "Same title in the live catalogue: one act, only the id format changed." },
  { id: "deed_04", title_ar: "صلاة الفجر في وقتها", description_ar: "تسجيل أداء الفجر في قسم رجال الفجر.", successor_id: null, successor_reason: null },
  { id: "deed_05", title_ar: "الاستغفار مئة مرة", description_ar: "استغفار موزع على اليوم.", successor_id: "deed-02", successor_reason: "Same title in the live catalogue: one act, only the id format changed." },
  { id: "deed_06", title_ar: "الصلاة على النبي ﷺ مئة مرة", description_ar: "مئة مرة موزعة على اليوم.", successor_id: "deed-03", successor_reason: "Same title in the live catalogue: one act, only the id format changed." },
  { id: "deed_07", title_ar: "دعاء لإفطار صائم", description_ar: "دعوة صائم للإفطار أو المساهمة فيه.", successor_id: null, successor_reason: null },
  { id: "deed_08", title_ar: "صدقة اليوم", description_ar: "صدقة ولو صغيرة.", successor_id: "deed-06", successor_reason: "Same title in the live catalogue: one act, only the id format changed." },
  { id: "deed_09", title_ar: "صلة الرحم", description_ar: "اتصال أو زيارة لقريب.", successor_id: null, successor_reason: null },
  { id: "deed_10", title_ar: "بر الوالدين", description_ar: "خدمة أو كلمة طيبة لوالديك.", successor_id: "deed-29", successor_reason: "Same title in the live catalogue: one act, only the id format changed." },
  { id: "deed_11", title_ar: "قراءة جزء من التفسير", description_ar: "صفحة تفسير لآية من ورد اليوم.", successor_id: null, successor_reason: null },
  { id: "deed_12", title_ar: "حفظ آية جديدة", description_ar: "حفظ آية ومراجعتها.", successor_id: "deed-15", successor_reason: "Same title in the live catalogue: one act, only the id format changed." },
  { id: "deed_13", title_ar: "مراجعة محفوظ القرآن", description_ar: "مراجعة صفحة محفوظة.", successor_id: null, successor_reason: null },
  { id: "deed_14", title_ar: "قيام الليل", description_ar: "ركعات في الليل ولو قليلة.", successor_id: "deed-13", successor_reason: "Same title in the live catalogue: one act, only the id format changed." },
  { id: "deed_15", title_ar: "الوتر", description_ar: "صلاة الوتر قبل النوم.", successor_id: "deed-17", successor_reason: "Same act: the new line names the prayer («صلاة الوتر») that the old line left as «الوتر»." },
  { id: "deed_16", title_ar: "الضحى", description_ar: "صلاة الضحى.", successor_id: "deed-12", successor_reason: "Same act: the new line names the prayer («صلاة الضحى») that the old line left as «الضحى»." },
  { id: "deed_17", title_ar: "السنن الرواتب", description_ar: "السنن قبل الفرائض وبعدها.", successor_id: "deed-18", successor_reason: "Same title in the live catalogue: one act, only the id format changed." },
  { id: "deed_18", title_ar: "إفطار صائم", description_ar: "تقديم إفطار لصائم.", successor_id: "deed-07", successor_reason: "Same title in the live catalogue: one act, only the id format changed." },
  { id: "deed_19", title_ar: "السحور", description_ar: "تسحير صائم أو مشاركة وجبة سحور.", successor_id: null, successor_reason: null },
  { id: "deed_20", title_ar: "كف الأذى", description_ar: "ترك جدال أو غيبة اليوم.", successor_id: null, successor_reason: null },
  { id: "deed_21", title_ar: "غض البصر", description_ar: "مجاهدة النفس اليوم.", successor_id: null, successor_reason: null },
  { id: "deed_22", title_ar: "الكلمة الطيبة", description_ar: "كلمة طيبة لثلاثة أشخاص.", successor_id: null, successor_reason: null },
  { id: "deed_23", title_ar: "إصلاح بين الناس", description_ar: "تقريب بين متخاصمين.", successor_id: "deed-23", successor_reason: "Same act: «إصلاح بين متخاصمين» is «إصلاح بين الناس» with its object made explicit." },
  { id: "deed_24", title_ar: "زيارة مريض", description_ar: "زيارة أو اتصال بمريض.", successor_id: "deed-11", successor_reason: "Same title in the live catalogue: one act, only the id format changed." },
  { id: "deed_25", title_ar: "قضاء حاجة محتاج", description_ar: "مساعدة عملية لأحد.", successor_id: "deed-10", successor_reason: "Same act of practical help: a need met («قضاء حاجة محتاج») against a person helped («مساعدة محتاج»)." },
  { id: "deed_26", title_ar: "إطعام طعام", description_ar: "إطعام شخص أو أسرة.", successor_id: null, successor_reason: null },
  { id: "deed_27", title_ar: "الدعاء للمسلمين", description_ar: "دعاء عام للمسلمين.", successor_id: "deed-30", successor_reason: "Same title in the live catalogue: one act, only the id format changed." },
  { id: "deed_28", title_ar: "دعاء ختم القرآن", description_ar: "دعاء عند نهاية الورد.", successor_id: null, successor_reason: null },
  { id: "deed_29", title_ar: "التسبيح مئة مرة", description_ar: "تسبيح موزع على اليوم.", successor_id: null, successor_reason: null },
  { id: "deed_30", title_ar: "التهليل مئة مرة", description_ar: "تهليل موزع على اليوم.", successor_id: null, successor_reason: null },
  { id: "deed_31", title_ar: "التكبير مئة مرة", description_ar: "تكبير موزع على اليوم.", successor_id: null, successor_reason: null },
  { id: "deed_32", title_ar: "الحوقلة مئة مرة", description_ar: "حوقلة موزعة على اليوم.", successor_id: null, successor_reason: null },
  { id: "deed_33", title_ar: "قراءة سورة الكهف", description_ar: "قراءة السورة كاملة.", successor_id: null, successor_reason: null },
  { id: "deed_34", title_ar: "قراءة سورة الملك", description_ar: "قراءة السورة كاملة.", successor_id: null, successor_reason: null },
  { id: "deed_35", title_ar: "صلاة الجماعة", description_ar: "حضور صلاة في المسجد إن أمكن.", successor_id: "deed-36", successor_reason: "Same act, word order only: «صلاة الجماعة» and «صلاة في جماعة»." },
  { id: "deed_36", title_ar: "التبكير للصلاة", description_ar: "حضور الصلاة في أول وقتها.", successor_id: null, successor_reason: null },
  { id: "deed_37", title_ar: "السواك والنظافة", description_ar: "عناية بالسواك والنظافة.", successor_id: null, successor_reason: null },
  { id: "deed_38", title_ar: "إماطة الأذى", description_ar: "إزالة أذى من الطريق.", successor_id: "deed-09", successor_reason: "Same title in the live catalogue: one act, only the id format changed." },
  { id: "deed_39", title_ar: "الصدق في الحديث", description_ar: "مراقبة الصدق طوال اليوم.", successor_id: null, successor_reason: null },
  { id: "deed_40", title_ar: "الأمانة في العمل", description_ar: "إتمام عمل على وجهه.", successor_id: null, successor_reason: null },
  { id: "deed_41", title_ar: "تخفيف استخدام الهاتف", description_ar: "ساعة بلا هاتف للعبادة أو الأهل.", successor_id: "deed-34", successor_reason: "Same intention, and the new line gives it a measure: «تخفيف استخدام الهاتف» against «ساعة بلا هاتف»." },
  { id: "deed_42", title_ar: "مشاركة علم نافع", description_ar: "إرسال فائدة لمن يحتاجها.", successor_id: null, successor_reason: null },
  { id: "deed_43", title_ar: "دعاء لوالديك", description_ar: "دعاء لهما في سجودك.", successor_id: "deed-04", successor_reason: "Same act: «دعاء لوالديك» and «الدعاء للوالدين»." },
  { id: "deed_44", title_ar: "توبة واستغفار بالقلب", description_ar: "وقفة محاسبة قصيرة.", successor_id: null, successor_reason: null },
  { id: "deed_45", title_ar: "قراءة صفحة في السيرة", description_ar: "صفحة من السيرة النبوية.", successor_id: null, successor_reason: null },
];

export const DEED_BY_ID = new Map<string, DeedEntry>([
  ...LIVE_DEEDS.map((d) => [d.id, { ...d, retired: false, successor_id: null }] as const),
  ...RETIRED_DEEDS.map(
    (d) => [d.id, { id: d.id, title_ar: d.title_ar, description_ar: d.description_ar, retired: true, successor_id: d.successor_id }] as const,
  ),
]);

/** Deterministic 32-bit hash so a user always gets the same rotation on every device. */
function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function permutation(userId: string): string[] {
  let state = hashSeed(userId) || 1;
  const next = () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };
  const ids = LIVE_DEEDS.map((d) => d.id);
  for (let i = ids.length - 1; i > 0; i--) {
    const j = next() % (i + 1);
    const tmp = ids[i]!;
    ids[i] = ids[j]!;
    ids[j] = tmp;
  }
  return ids;
}

/**
 * 30 deeds for one Ramadan day, drawn only from the live catalogue. The user's own permutation is
 * walked with a rotating offset of 30, so all 45 deeds are used before any repeats, and the same
 * user+day always gets the same 30.
 */
export function deedsForDay(userId: string, ramadanDay: number): string[] {
  const order = permutation(userId);
  const offset = ((Math.max(1, ramadanDay) - 1) * 30) % order.length;
  const out: string[] = [];
  for (let i = 0; i < 30; i++) out.push(order[(offset + i) % order.length]!);
  return out;
}
