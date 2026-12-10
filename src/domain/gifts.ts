export interface Gift {
  id: string;
  name_ar: string;
  emoji: string;
  description_ar: string;
  category: string;
}

/** Symbolic Ramadan gifts. Not currency, not purchasable, no monetary value. */
export const GIFTS: Gift[] = [
  { id: "gift_lantern", name_ar: "فانوس رمضان", emoji: "🏮", description_ar: "فانوس يضيء المحادثة.", category: "classic" },
  { id: "gift_dates", name_ar: "تمر الإفطار", emoji: "🌴", description_ar: "طبق تمر للإفطار.", category: "iftar" },
  { id: "gift_water", name_ar: "كوب ماء", emoji: "💧", description_ar: "ماء بارد على الإفطار.", category: "iftar" },
  { id: "gift_coffee", name_ar: "قهوة السحور", emoji: "☕", description_ar: "فنجان قهوة للسحور.", category: "suhoor" },
  { id: "gift_moon", name_ar: "هلال", emoji: "🌙", description_ar: "هلال رمضان.", category: "classic" },
  { id: "gift_star", name_ar: "نجمة", emoji: "⭐", description_ar: "نجمة في سماء رمضان.", category: "classic" },
  { id: "gift_quran", name_ar: "مصحف", emoji: "📖", description_ar: "مصحف هدية.", category: "quran" },
  { id: "gift_beads", name_ar: "سبحة", emoji: "📿", description_ar: "سبحة للذكر.", category: "worship" },
  { id: "gift_prayer_mat", name_ar: "سجادة صلاة", emoji: "🕌", description_ar: "سجادة صلاة.", category: "worship" },
  { id: "gift_roses", name_ar: "ورد", emoji: "🌹", description_ar: "وردة تهنئة.", category: "greeting" },
  { id: "gift_dua", name_ar: "دعوة", emoji: "🤲", description_ar: "دعوة صادقة.", category: "greeting" },
  { id: "gift_heart", name_ar: "قلب", emoji: "💚", description_ar: "محبة في الله.", category: "greeting" },
  { id: "gift_sweet", name_ar: "حلوى العيد", emoji: "🍬", description_ar: "حلوى العيد.", category: "eid" },
  { id: "gift_fireworks", name_ar: "فرحة العيد", emoji: "🎉", description_ar: "فرحة العيد.", category: "eid" },
  { id: "gift_kahk", name_ar: "كحك العيد", emoji: "🥮", description_ar: "كحك العيد.", category: "eid" },
];

export const GIFT_BY_ID = new Map(GIFTS.map((g) => [g.id, g]));
