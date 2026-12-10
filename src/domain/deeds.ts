export interface Deed {
  id: string;
  title_ar: string;
  description_ar: string;
}

/**
 * 45 daily deeds. Titles describe an action only; no hadith text and no reward claims are
 * invented here. Points are fixed by the points engine, not by this list.
 */
export const DEEDS: Deed[] = [
  { id: "deed_01", title_ar: "قراءة صفحة من القرآن", description_ar: "صفحة واحدة على الأقل بترتيل وتدبر." },
  { id: "deed_02", title_ar: "أذكار الصباح", description_ar: "أذكار الصباح كاملة في وقتها." },
  { id: "deed_03", title_ar: "أذكار المساء", description_ar: "أذكار المساء كاملة في وقتها." },
  { id: "deed_04", title_ar: "صلاة الفجر في وقتها", description_ar: "تسجيل أداء الفجر في قسم رجال الفجر." },
  { id: "deed_05", title_ar: "الاستغفار مئة مرة", description_ar: "استغفار موزع على اليوم." },
  { id: "deed_06", title_ar: "الصلاة على النبي ﷺ مئة مرة", description_ar: "مئة مرة موزعة على اليوم." },
  { id: "deed_07", title_ar: "دعاء لإفطار صائم", description_ar: "دعوة صائم للإفطار أو المساهمة فيه." },
  { id: "deed_08", title_ar: "صدقة اليوم", description_ar: "صدقة ولو صغيرة." },
  { id: "deed_09", title_ar: "صلة الرحم", description_ar: "اتصال أو زيارة لقريب." },
  { id: "deed_10", title_ar: "بر الوالدين", description_ar: "خدمة أو كلمة طيبة لوالديك." },
  { id: "deed_11", title_ar: "قراءة جزء من التفسير", description_ar: "صفحة تفسير لآية من ورد اليوم." },
  { id: "deed_12", title_ar: "حفظ آية جديدة", description_ar: "حفظ آية ومراجعتها." },
  { id: "deed_13", title_ar: "مراجعة محفوظ القرآن", description_ar: "مراجعة صفحة محفوظة." },
  { id: "deed_14", title_ar: "قيام الليل", description_ar: "ركعات في الليل ولو قليلة." },
  { id: "deed_15", title_ar: "الوتر", description_ar: "صلاة الوتر قبل النوم." },
  { id: "deed_16", title_ar: "الضحى", description_ar: "صلاة الضحى." },
  { id: "deed_17", title_ar: "السنن الرواتب", description_ar: "السنن قبل الفرائض وبعدها." },
  { id: "deed_18", title_ar: "إفطار صائم", description_ar: "تقديم إفطار لصائم." },
  { id: "deed_19", title_ar: "السحور", description_ar: "تسحير صائم أو مشاركة وجبة سحور." },
  { id: "deed_20", title_ar: "كف الأذى", description_ar: "ترك جدال أو غيبة اليوم." },
  { id: "deed_21", title_ar: "غض البصر", description_ar: "مجاهدة النفس اليوم." },
  { id: "deed_22", title_ar: "الكلمة الطيبة", description_ar: "كلمة طيبة لثلاثة أشخاص." },
  { id: "deed_23", title_ar: "إصلاح بين الناس", description_ar: "تقريب بين متخاصمين." },
  { id: "deed_24", title_ar: "زيارة مريض", description_ar: "زيارة أو اتصال بمريض." },
  { id: "deed_25", title_ar: "قضاء حاجة محتاج", description_ar: "مساعدة عملية لأحد." },
  { id: "deed_26", title_ar: "إطعام طعام", description_ar: "إطعام شخص أو أسرة." },
  { id: "deed_27", title_ar: "الدعاء للمسلمين", description_ar: "دعاء عام للمسلمين." },
  { id: "deed_28", title_ar: "دعاء ختم القرآن", description_ar: "دعاء عند نهاية الورد." },
  { id: "deed_29", title_ar: "التسبيح مئة مرة", description_ar: "تسبيح موزع على اليوم." },
  { id: "deed_30", title_ar: "التهليل مئة مرة", description_ar: "تهليل موزع على اليوم." },
  { id: "deed_31", title_ar: "التكبير مئة مرة", description_ar: "تكبير موزع على اليوم." },
  { id: "deed_32", title_ar: "الحوقلة مئة مرة", description_ar: "حوقلة موزعة على اليوم." },
  { id: "deed_33", title_ar: "قراءة سورة الكهف", description_ar: "قراءة السورة كاملة." },
  { id: "deed_34", title_ar: "قراءة سورة الملك", description_ar: "قراءة السورة كاملة." },
  { id: "deed_35", title_ar: "صلاة الجماعة", description_ar: "حضور صلاة في المسجد إن أمكن." },
  { id: "deed_36", title_ar: "التبكير للصلاة", description_ar: "حضور الصلاة في أول وقتها." },
  { id: "deed_37", title_ar: "السواك والنظافة", description_ar: "عناية بالسواك والنظافة." },
  { id: "deed_38", title_ar: "إماطة الأذى", description_ar: "إزالة أذى من الطريق." },
  { id: "deed_39", title_ar: "الصدق في الحديث", description_ar: "مراقبة الصدق طوال اليوم." },
  { id: "deed_40", title_ar: "الأمانة في العمل", description_ar: "إتمام عمل على وجهه." },
  { id: "deed_41", title_ar: "تخفيف استخدام الهاتف", description_ar: "ساعة بلا هاتف للعبادة أو الأهل." },
  { id: "deed_42", title_ar: "مشاركة علم نافع", description_ar: "إرسال فائدة لمن يحتاجها." },
  { id: "deed_43", title_ar: "دعاء لوالديك", description_ar: "دعاء لهما في سجودك." },
  { id: "deed_44", title_ar: "توبة واستغفار بالقلب", description_ar: "وقفة محاسبة قصيرة." },
  { id: "deed_45", title_ar: "قراءة صفحة في السيرة", description_ar: "صفحة من السيرة النبوية." },
];

export const DEED_BY_ID = new Map(DEEDS.map((d) => [d.id, d]));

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
  const ids = DEEDS.map((d) => d.id);
  for (let i = ids.length - 1; i > 0; i--) {
    const j = next() % (i + 1);
    const tmp = ids[i]!;
    ids[i] = ids[j]!;
    ids[j] = tmp;
  }
  return ids;
}

/**
 * 30 deeds for one Ramadan day. The user's own permutation is walked with a rotating offset of
 * 30, so all 45 deeds are used before any repeats, and the same user+day always gets the same 30.
 */
export function deedsForDay(userId: string, ramadanDay: number): string[] {
  const order = permutation(userId);
  const offset = ((Math.max(1, ramadanDay) - 1) * 30) % order.length;
  const out: string[] = [];
  for (let i = 0; i < 30; i++) out.push(order[(offset + i) % order.length]!);
  return out;
}
