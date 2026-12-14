// What changed in the latest update, shown once to everyone who used nuj before it
// (see whatsNewFor in server.js). Give each release a new id; people who've seen
// that id don't see it again. Write it for the people using nuj, not for developers.
export const LATEST_RELEASE = {
  id: '2026-12-tailored-resumes',
  title: "What's new in nuj",
  // Whether it comes with a new RESCAN_ID, to say everyone's emails are being read again.
  rescan: false,
  items: [
    {
      title: 'A finished resume for each job',
      text: 'Paste a job description on the Resume page and nuj makes a version of your resume for it: reworded, reordered, fitted to one page, and ready to download as a PDF or Word file. Your own resume stays as it is.',
      needs: 'ai',
    },
    {
      title: 'Nothing you can\'t back up',
      text: "Every line has to come from your resume or your facts. If the AI claims a skill or number you never mentioned, nuj keeps your own words and tells you. You'll also see what the job asks for that you don't show yet.",
      needs: 'ai',
    },
    {
      title: 'My facts',
      text: "Keep the numbers, projects and corrections that don't fit on your resume in one place, so a tailored resume can use them when a job calls for it. You can also mark jobs that should always stay on.",
      needs: 'ai',
    },
  ],
};

// The one-time re-read of everyone's emails with the new sorting (owner excepted).
// Change the id to run another one after a future change to sorting.
export const RESCAN_ID = 'rescan-2026-12-interview-times';
