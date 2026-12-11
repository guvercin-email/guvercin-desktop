// Search matching that ignores case and accents, so "sifre" finds "Şifre",
// "iletim" finds "İletim" and dotless ı counts as i.
export function foldSearchText(value) {
    return String(value ?? '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .replace(/ı/g, 'i')
}
