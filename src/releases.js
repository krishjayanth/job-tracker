// What changed in the latest update, shown once to everyone who used nuj before it
// (see whatsNewFor in server.js). Give each release a new id; people who've seen
// that id don't see it again. Write it for the people using nuj, not for developers.
export const LATEST_RELEASE = {
  id: '2026-12-interview-times',
  title: "What's new in nuj",
  items: [
    {
      title: 'Interviews show their day and time',
      text: "When an interview email says when it is, nuj now reads the day and time and puts it on your calendar. Interviews no longer show a deadline.",
    },
    {
      title: 'Each application shows what matters at its stage',
      text: 'Open an application to see the deadline for an assessment, the day and time of an interview, how long you have been waiting, or how it ended, right at the top.',
    },
  ],
};

// The one-time re-read of everyone's emails with the new sorting (owner excepted).
// Change the id to run another one after a future change to sorting.
export const RESCAN_ID = 'rescan-2026-12-interview-times';
