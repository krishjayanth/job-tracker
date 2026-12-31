// The resume format of Texas A&M's Mays Business School, which every resume nuj makes is in:
// tailored ones (resumefile.js lays the page out) and ones built in LaTeX (latex.js).

// Whether some words are dates rather than a place.
export const DATED = /\b(?:19|20)\d\d\b|['’‘]\d\d\b|\b\d{1,2}\/\d{2}\b|\b(?:present|current|ongoing)\b/i;

// "Awards: Lakeside Scholar" has its label in bold, as the format does.
export const LABEL = /^\p{Lu}[\p{L}&/-]*(?: [\p{L}&/-]+){0,2}:(?= )/u;

// An entry the way the Mays format has it, however the resume or the AI's reading of it did
// (many put the role and dates on top): the employer, school or
// project with its place, over the role, degree or tools with the dates. Nothing is reworded,
// only which of the four corners each sits in; what's unclear stays where it was.
//
// Dates belong with the role and a place with the employer, so where they were says which name is
// which, unless only the other one reads like a role ("Harbor Labs, June 2026" over "Software
// Intern, Springfield"). A role's word alone decides nothing while the dates say otherwise:
// plenty of employers have one in their name ("Captain D's", "Volunteer Houston").
const ROLE = /\b(engineer|developer|programmer|intern|internship|assistant|manager|lead|leader|analyst|scientist|designer|architect|consultant|director|coordinator|officer|president|founder|captain|chair|chairman|chairwoman|chairperson|treasurer|secretary|member|volunteer|mentor|tutor|teacher|instructor|specialist|associate|representative|technician|researcher|fellow|administrator|supervisor|trainee|apprentice|clerk|cashier|cook|aide|crew|counselor|lifeguard|barista|server|nurse|accountant|editor|writer|ambassador|advisor|contractor|head|vp|c[eto]o)\b/i;
const DEGREE = /\b(bachelor|master|associate|doctor|diploma|minor|major|b\.?\s?[as]\.?|m\.?\s?[as]\.?|bba|mba|ph\.?d|ged)\b/i;
const SCHOOL = /\b(university|college|school|institute|academy|polytechnic)\b/i;
export function maysOrder({ title, right, subtitle, subright, tech }, section, kind = '') {
  const project = kind === 'projects' || /project/i.test(section);
  const school = !project && /educat|schooling|^\s*academics?\s*$|academic background/i.test(section);
  // `tools`: the second line is what it was made with, not a name for it (see entryFor).
  const tools = Boolean(title && !subtitle && tech) || (project && /,/.test(subtitle));
  if (title && !subtitle && tech) { subtitle = tech; tech = ''; }
  const datesOnTop = DATED.test(right) && !DATED.test(subright);
  if (title && subtitle && !project && !tools) {
    const [top, under] = [title, subtitle];
    const swap = datesOnTop
      ? (school ? !(SCHOOL.test(top) && !DEGREE.test(top) && !SCHOOL.test(under)) : !(ROLE.test(under) && !ROLE.test(top)))
      : !DATED.test(subright) && (school ? DEGREE.test(top) && !SCHOOL.test(top) && SCHOOL.test(under) : ROLE.test(top) && !ROLE.test(under));
    if (swap) [title, subtitle] = [under, top];
  }
  // With nothing to put beside them on a second line, dates stay on the first.
  if (datesOnTop && (subtitle || subright)) [right, subright] = [subright, right];
  return { title, right, subtitle, subright, tech, ...(tools && { tools }) };
}
