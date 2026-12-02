"""Сумма прописью для квитанции."""

from __future__ import annotations

from decimal import Decimal

_BELOW_20_MALE = (
    "ноль",
    "один",
    "два",
    "три",
    "четыре",
    "пять",
    "шесть",
    "семь",
    "восемь",
    "девять",
    "десять",
    "одиннадцать",
    "двенадцать",
    "тринадцать",
    "четырнадцать",
    "пятнадцать",
    "шестнадцать",
    "семнадцать",
    "восемнадцать",
    "девятнадцать",
)
_BELOW_20_FEMALE = (
    "ноль",
    "одна",
    "две",
    *_BELOW_20_MALE[3:],
)
_TENS = (
    "",
    "",
    "двадцать",
    "тридцать",
    "сорок",
    "пятьдесят",
    "шестьдесят",
    "семьдесят",
    "восемьдесят",
    "девяносто",
)
_HUNDREDS = (
    "",
    "сто",
    "двести",
    "триста",
    "четыреста",
    "пятьсот",
    "шестьсот",
    "семьсот",
    "восемьсот",
    "девятьсот",
)


def _plural(value: int, one: str, few: str, many: str) -> str:
    number = abs(value) % 100
    if 11 <= number <= 14:
        return many
    last = number % 10
    if last == 1:
        return one
    if 2 <= last <= 4:
        return few
    return many


def _group(value: int, *, female: bool) -> str:
    words: list[str] = []
    hundreds = value // 100
    rest = value % 100
    if hundreds:
        words.append(_HUNDREDS[hundreds])
    below_20 = _BELOW_20_FEMALE if female else _BELOW_20_MALE
    if rest >= 20:
        words.append(_TENS[rest // 10])
        ones = rest % 10
        if ones:
            words.append(below_20[ones])
    elif rest > 0:
        words.append(below_20[rest])
    return " ".join(words)


def amount_in_words(amount: Decimal) -> str:
    """«Двадцать тысяч рублей 00 копеек»."""
    quantized = abs(amount.quantize(Decimal("0.01")))
    total_kopecks = int(quantized * 100)
    rubles = total_kopecks // 100
    kopecks = total_kopecks % 100

    parts: list[str] = []
    if rubles == 0:
        parts.append("ноль")
    else:
        rest = rubles
        for scale, forms, female in (
            (1_000_000_000, ("миллиард", "миллиарда", "миллиардов"), False),
            (1_000_000, ("миллион", "миллиона", "миллионов"), False),
            (1_000, ("тысяча", "тысячи", "тысяч"), True),
        ):
            chunk = rest // scale
            rest %= scale
            if chunk:
                parts.append(_group(chunk, female=female))
                parts.append(_plural(chunk, *forms))
        if rest:
            parts.append(_group(rest, female=False))

    parts.append(_plural(rubles, "рубль", "рубля", "рублей"))
    parts.append(f"{kopecks:02d}")
    parts.append(_plural(kopecks, "копейка", "копейки", "копеек"))
    text = " ".join(parts)
    return text[:1].upper() + text[1:]
