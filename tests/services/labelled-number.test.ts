/**
 * @fileoverview The one function that splits "a label and a number" for both a
 * published value and a caller's: which texts beside a number are read as its
 * label or a remark on it, which are part of the number, and which mean the
 * field holds more than one number. Every published form is a real value from the
 * OFAC, EU, UK, or UN list.
 * @module tests/services/labelled-number.test
 */

import { describe, expect, it } from 'vitest';
import { labelledNumber } from '@/services/screening/labelled-number.js';

const numberOf = (value: string) => labelledNumber(value)?.number;

describe('labelledNumber — a label before the number', () => {
  it.each([
    // Ends in a colon or `#`.
    ['INN: 673007530451', '673007530451'],
    ['Trade register number:126793', '126793'],
    ['BIN/OGRN: 5137746009990', '5137746009990'],
    ['(ИНН): 773388080811', '773388080811'],
    ['Corporate Identification Number (CIN): U74999HR2023OPC109285', 'U74999HR2023OPC109285'],
    ['VAT number: BE480224531', 'BE480224531'],
    ['CR: 2756979', '2756979'],
    ['NIT # 816004106-0', '816004106-0'],
    // Ends in a dash after a space, or a dash the number touches.
    ['TIN - 7805060220', '7805060220'],
    ['INN – 7722779734', '7722779734'],
    ['Russian INN -7725413350', '7725413350'],
    ['Russian TIN number - \n6310000160', '6310000160'],
    ['SRN - CA/BG/2019B520', 'CA/BG/2019B520'],
    ['France SIREN Number - 889 164 687', '889 164 687'],
    // Ends in a word for "number".
    ['Libyan Passport No. 96/184442', '96/184442'],
    ['BPA Nr. 1336597587', '1336597587'],
    ['CR No. 2182045', '2182045'],
    ['Kuwait,  number 273030601222', '273030601222'],
    ['Panama Folio Number - Folio Nº 155737650', '155737650'],
    ['Passport No.96/184442', '96/184442'],
    ['Passport № 96/184442', '96/184442'],
    ['INN number- 7708514824', '7708514824'],
    [
      'Laissez-passer no. N°235/MISPAT/DIRCAB/DGPC/DGAEI/SI/SP',
      '235/MISPAT/DIRCAB/DGPC/DGAEI/SI/SP',
    ],
    ['N°235/MISPAT/DIRCAB/DGPC/DGAEI/SI/SP', '235/MISPAT/DIRCAB/DGPC/DGAEI/SI/SP'],
    // An abbreviation or a word alone.
    ['TIN 7813252159', '7813252159'],
    ['КПП 771701001', '771701001'],
    ['Tax ID 7802059185', '7802059185'],
    ['BIK 044525273', '044525273'],
    ['BIK (RU) 044525769', '044525769'],
    ['Russia TIN- 3528000597', '3528000597'],
    ['RIF J-31069374-9', 'J-31069374-9'],
    ['C.U.R.P. TOFJ601019HSLRLV08', 'TOFJ601019HSLRLV08'],
    ['USREOU code 3482347', '3482347'],
    ['Diplomatic Passport D014433', 'D014433'],
    ['Libya B/002210', 'B/002210'],
    ['Haiti 004-341-263-3', '004-341-263-3'],
    ['cedula 6095803', '6095803'],
    ['PASSPORT 96/184442', '96/184442'],
    // One label after another.
    ['Tax Identification Number: INN: 7840392660', '7840392660'],
    ['Tax Identification Number: INN 7801047839', '7801047839'],
    ['Iran Registration No. - 126785', '126785'],
  ])('splits %j', (value, number) => {
    expect(numberOf(value)).toBe(number);
  });

  it.each([
    ['Afghan passport number SE 012820', 'SE 012820'],
    ['Passport: OA 454044', 'OA 454044'],
    ['Passport B CH 4930920', 'B CH 4930920'],
    ['German travel document (“Reiseausweis”) A 0139243', 'A 0139243'],
    ['Registration No. HRB 81573', 'HRB 81573'],
  ])('keeps a letter series with the number of %j', (value, number) => {
    expect(numberOf(value)).toBe(number);
  });
});

describe('labelledNumber — a label or a remark after the number', () => {
  it.each([
    ['7706061801 (INN)', '7706061801'],
    ['9704263563 (Russia TIN)', '9704263563'],
    ['100211261(УНП)', '100211261'],
    ['7813654490 - TIN', '7813654490'],
    ['9709056472 - Russia INN', '9709056472'],
    ['1037739635890 (Russia)', '1037739635890'],
    ['HRB 770549 (Stuttgart)', 'HRB 770549'],
    ['R00005943, South Sudan', 'R00005943'],
    ['A 0139243 German travel document', 'A 0139243'],
    ['1067746244026 dated 27/07/1992', '1067746244026'],
    ['A00195974 (expires on 16 Dec. 2029)', 'A00195974'],
  ])('splits %j', (value, number) => {
    expect(numberOf(value)).toBe(number);
  });

  it.each([
    ['Tax ID No. 7813491943 (Russia)', '7813491943'],
    ['Social Security Number 423-31-3021 (US)', '423-31-3021'],
    ['Indonesia, number T710219 (issued in Sukoharjo, Central Java, Indonesia)', 'T710219'],
  ])('splits a label before and a remark after in %j', (value, number) => {
    expect(numberOf(value)).toBe(number);
  });

  it('joins a series and a number the list prints "No" between', () => {
    expect(numberOf('series 4507 No 336855')).toBe('4507 336855');
    expect(numberOf('8208 No. 555627')).toBe('8208 555627');
    expect(numberOf('Russian passport number 8208 No. 555627')).toBe('8208 555627');
  });
});

describe('labelledNumber — values left whole', () => {
  it.each([
    // The letters are a register or series prefix, part of the number.
    'HRB 81573',
    'hrb 81573',
    'HE 246301',
    'BG 121024920',
    'PS 927120050',
    'PS- 563410163',
    'TR-P 614 166',
    'B CH 4930920',
    '601800 CN',
    'FN 161285 i',
    '311748 3301 OOO',
    // The bracketed part is in the number.
    '12/SAKHANA(N)020199',
    'K357514(4)',
    'IT022428/2014(G)',
    '14(RV. NO: 103100149)',
    // No label, or no number.
    '7831000122',
    '96/184442',
    '+7 (495) 718-84-11',
    'EP-MMH',
    'Presumption of denial for all others.',
    'IMO',
    '---',
    '',
  ])('does not split %j', (value) => {
    expect(labelledNumber(value)).toBeUndefined();
  });

  it.each([
    'INN: 7719898900 \nOGRN: 5147746464234',
    'OGRN: 1027739090708 INN: 7731018133',
    'OGRN 1247700658149\nTIN 9703192415',
    'OGRN: 1027800000084; INN: 7831000122',
    'INN:7831000122/OGRN:1027800000084',
    'INN: 7720891730 / KPP: 772201001',
    'KPP 997950001 / 770401001',
    '(УНН/ИНН): 190950894 (Belarus),  \n7704734000/770301001 (Russia)',
    'Tax ID No. 7735007358 (Russia); Registration Number 1027700073466 (Russia)',
    '440111000105746 (Company registration number)\n190748254 (China Organisation code)',
    '310115002630983\nUnified Social Credit Code: 9131011533249393X3',
    '467323, Doc. 694710',
    'Correspondent account: 30101810900000000345 in OCC No 1 of the Main Directorate of the Bank of Russia',
    'BvD ID: IRFEB54525\nSWIFT/BIC – SINAIRTH',
    'INN: 7831000122, SWIFT: BADJRUMM',
    'INN: 7831000122 (SWIFT BADJRUMM)',
    'SWIFT/BIN KHJBSDKH / 5040942458',
    'SWIFT BADJRUMM INN 7831000122',
  ])('does not split a field holding more than one number: %j', (value) => {
    expect(labelledNumber(value)).toBeUndefined();
  });
});

describe('labelledNumber — a label that names a category', () => {
  it.each([
    ['IMO: 9299719', '9299719'],
    ['IMO#9299719', '9299719'],
    ['IMO No. 9299719', '9299719'],
    ['IMO No.9299719', '9299719'],
    ['IMO Nr. 9299719', '9299719'],
    ['IMO number 9299719', '9299719'],
    ['imo number: 9299719', '9299719'],
    ['Vessel IMO – 9299719', '9299719'],
    ['imo-9299719', '9299719'],
    ['IMO/9299719', '9299719'],
    ['0427410 (IMO Company Number)', '0427410'],
  ])('reads %j as an IMO number', (value, number) => {
    expect(labelledNumber(value)).toEqual({ category: 'imo', number });
  });

  it.each([
    ['BIC DCBKKPPY', 'DCBKKPPY'],
    ['BIC: DCBKKPPY', 'DCBKKPPY'],
    ['SWIFT code DCBKKPPYXXX', 'DCBKKPPYXXX'],
    ['SWIFT/BIC - BIJORU66', 'BIJORU66'],
    ['BIC/SWIFT code: DCBK KPPY', 'DCBKKPPY'],
    ['DCBKKPPY (SWIFT)', 'DCBKKPPY'],
    ['BIC BICIFRPP', 'BICIFRPP'],
  ])('reads %j as a SWIFT/BIC code', (value, number) => {
    expect(labelledNumber(value)).toEqual({ category: 'swift_bic', number });
  });

  it('never strips the letters of a code that itself begins with BIC', () => {
    expect(labelledNumber('BICIFRPP')).toBeUndefined();
    expect(labelledNumber('BICI FRPP')).toBeUndefined();
    expect(labelledNumber('BICIFRPPXXX')).toBeUndefined();
  });

  it('reads a bank number under a BIC label as a number of no category', () => {
    expect(labelledNumber('BIC 044525204')).toEqual({ number: '044525204' });
  });

  it('names no category for another label', () => {
    expect(labelledNumber('INN: 7831000122')).toEqual({ number: '7831000122' });
  });
});

describe('labelledNumber — a wallet address', () => {
  const ETH = '0x098B716B8Aaf21512996dC57EB0615e2383E2f96';
  const XBT = '12aNKp2iDKuhEde2YfPdd4DFGenRUTKupL';

  it.each([
    [`ethereum:${ETH}`, ETH],
    [`ETH ${ETH}`, ETH],
    [`bitcoin:${XBT}`, XBT],
    [`Digital Currency Address - XBT ${XBT}`, XBT],
    // Base58 can happen to hold no digit.
    ['tron:TUoixKFaWVsHxGWgnYyMzpkrTYqUVvHaBc', 'TUoixKFaWVsHxGWgnYyMzpkrTYqUVvHaBc'],
  ])('takes the address after any label in %j, its case kept', (value, address) => {
    expect(numberOf(value)).toBe(address);
  });
});

describe('labelledNumber — spelling', () => {
  it('reads compatibility forms and ignores invisible characters', () => {
    expect(numberOf('ＩＮＮ： ７８３１０００１２２')).toBe('7831000122');
    expect(numberOf('INN:\u{200B} 7831000122\u{FEFF}')).toBe('7831000122');
    expect(numberOf('INN\u{A0}7831000122')).toBe('7831000122');
  });
});

/**
 * CPU of the split as its input doubles, up to 64 times the first size. Each
 * larger size is timed beside the first one again and the least growth counts,
 * so a pause or a slower core only ever adds time.
 */
describe('labelledNumber — cost', () => {
  it.each([
    { name: 'one digit run', make: (n: number) => `INN ${'1'.repeat(n)}`, largest: 320_000 },
    { name: 'one letter run', make: (n: number) => `${'a'.repeat(n)}1`, largest: 80_000 },
    {
      name: 'spaces',
      make: (n: number) => `INN${' '.repeat(n)}1${' '.repeat(n)}x`,
      largest: 80_000,
    },
    { name: 'dashes', make: (n: number) => `INN ${'- '.repeat(n / 2)}1`, largest: 80_000 },
    { name: 'colons', make: (n: number) => `${'a: '.repeat(n / 3)}1`, largest: 80_000 },
    { name: 'number words', make: (n: number) => `${'No. '.repeat(n / 4)}1`, largest: 80_000 },
    { name: 'open brackets', make: (n: number) => `1 ${'(a '.repeat(n / 3)}`, largest: 80_000 },
    { name: 'short words', make: (n: number) => `${'ab '.repeat(n / 3)}1`, largest: 80_000 },
    { name: 'digit groups', make: (n: number) => `INN ${'12 '.repeat(n / 3)}`, largest: 80_000 },
    { name: 'inner No', make: (n: number) => `${'1 No '.repeat(n / 5)}1`, largest: 80_000 },
    { name: 'date remarks', make: (n: number) => `1${' dated'.repeat(n / 6)}`, largest: 80_000 },
    { name: 'BIC words', make: (n: number) => 'SWIFT BIC '.repeat(n / 10), largest: 80_000 },
    {
      name: 'one line ending in a break',
      make: (n: number) => `${'§1 x'.repeat(n / 4)}\ny`,
      largest: 80_000,
    },
    {
      name: 'breaks throughout',
      make: (n: number) => `INN${'  \r\n'.repeat(n / 4)}1`,
      largest: 80_000,
    },
  ])(
    'grows no faster than the input: $name',
    ({ make, largest }) => {
      const measure = (input: string, repeats: number): number => {
        const start = process.threadCpuUsage();
        for (let i = 0; i < repeats; i++) labelledNumber(input);
        const elapsed = process.threadCpuUsage(start);
        return (elapsed.user + elapsed.system) / repeats;
      };
      const baseline = make(5_000);
      measure(baseline, 64);
      for (let size = 10_000; size <= largest; size *= 2) {
        const input = make(size);
        const samples = Array.from({ length: 5 }, () => {
          const small = measure(baseline, 32);
          const large = measure(input, 4);
          return { large, growth: large / small };
        });
        expect(Math.min(...samples.map(({ large }) => large))).toBeLessThan(100_000);
        expect(Math.min(...samples.map(({ growth }) => growth))).toBeLessThan(256);
      }
    },
    0,
  );
});
