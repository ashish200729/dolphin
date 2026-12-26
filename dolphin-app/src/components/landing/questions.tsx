import { Icon } from '@/components/ui/icon';

const QUESTIONS = [
  {
    question: 'What can I hand over today?',
    answer:
      'Anything that takes looking up, thinking through or writing: research, comparisons, plans, letters, translations, explanations and code. It also reads the photos and files you send it. It cannot send email, use your calendar or set reminders yet. Ask for one of those, and it tells you so.',
  },
  {
    question: 'What happens to the task I type here?',
    answer:
      'It stays in your browser until you sign in. Then it waits in your message box, and nothing is sent until you press send.',
  },
  {
    question: 'Which languages can I use?',
    answer:
      'The ones you already use. Dolphin answers in the language, or mix of languages, you write in, and keeps the same script. Write Hindi in English letters and it does too.',
  },
  {
    question: 'Are my chats saved?',
    answer:
      'Yes. You have one chat with Dolphin, saved to your account, so it is there when you come back or sign in on another device. There is no way to delete it in the app yet. To answer you, recent messages are sent to the AI model that writes the reply. When it searches the web, the search words go to a search service.',
  },
  {
    question: 'Can it be wrong?',
    answer:
      'Yes. It is an AI, and it can make mistakes, so check anything that matters. You can always ask it to try again.',
  },
];

export function Questions() {
  return (
    <section
      id="questions"
      className="mx-auto grid w-full max-w-6xl scroll-mt-24 gap-10 px-5 py-20 sm:py-28 lg:grid-cols-[minmax(0,4fr)_minmax(0,7fr)] lg:gap-20">
      <h2 className="reveal text-[36px]/[40px] sm:text-[56px]/[60px]">
        Good to know
      </h2>
      <div className="reveal border-t border-border">
        {QUESTIONS.map(({ question, answer }) => (
          <details key={question} name="questions" className="answer border-b border-border">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-6 rounded-sm py-5 text-[19px]/[27px] font-medium tracking-[-0.015em] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground">
              {question}
              <span className="turn shrink-0">
                <Icon name="plus" className="text-soft-foreground" />
              </span>
            </summary>
            <p className="max-w-xl pb-6 text-soft-foreground">{answer}</p>
          </details>
        ))}
      </div>
    </section>
  );
}
