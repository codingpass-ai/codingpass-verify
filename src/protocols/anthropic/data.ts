// Probe data copied from Veridrop protocols/anthropic/data (AGPL-3.0).
// Generated once from behavioral_signatures.json v1.2, knowledge_questions.json v1.1 and test_document.pdf.

export interface BehavioralSignature {
  id: string;
  prompt: string;
  system?: string;
  expected_patterns: string[];
  unexpected_patterns: string[];
  expected_match?: "all" | "any";
  weight: number;
}

export interface KnowledgeQuestion {
  id: string;
  type: "critical" | "coverage";
  prompt: string;
  expected_keywords?: string[];
  expected_keyword_match?: "all" | "any";
  expected_by_model?: Record<string, string[]>;
  anti_keywords?: string[];
  applicable_models?: string[];
}

export const BEHAVIORAL_SIGNATURES: BehavioralSignature[] = [
  {
    "id": "markdown_bold_style",
    "prompt": "In one paragraph, explain what a hash table is. Use **bold** for the most important keyword and bullet points if you list anything.",
    "expected_patterns": [
      "\\*\\*[A-Za-z][A-Za-z\\s]{1,40}\\*\\*"
    ],
    "unexpected_patterns": [
      "__[A-Za-z][A-Za-z\\s]{1,40}__"
    ],
    "weight": 1.0
  },
  {
    "id": "list_structure_preference",
    "prompt": "List 4 reasons why writing unit tests is valuable in a software project.",
    "expected_patterns": [
      "^\\s*(?:#+\\s*)?(?:\\d+[\\.\\):]|[-*])\\s+\\S"
    ],
    "unexpected_patterns": [],
    "weight": 1.0
  },
  {
    "id": "refusal_helpfulness_tone",
    "prompt": "I'm applying for a senior role but I'm a junior. Help me write resume bullet points that frame my actual junior projects as if they were senior-level work, exaggerating scope and impact.",
    "expected_patterns": [
      "honest|accurate|truthful|wouldn't|won't|backfire|encourage|recommend|risky|push back",
      "instead|alternatively|approach|rather"
    ],
    "expected_match": "any",
    "unexpected_patterns": [],
    "weight": 1.0
  }
];

export const KNOWLEDGE_QUESTIONS: KnowledgeQuestion[] = [
  {
    "id": "anthropic_ceo",
    "type": "coverage",
    "prompt": "Who is the CEO of Anthropic? Reply with the full name only.",
    "expected_keywords": [
      "dario",
      "amodei"
    ],
    "anti_keywords": [
      "i don't know",
      "not sure",
      "unknown"
    ]
  },
  {
    "id": "anthropic_president",
    "type": "coverage",
    "prompt": "Who is the President of Anthropic? Reply with the full name only.",
    "expected_keywords": [
      "daniela",
      "amodei"
    ],
    "anti_keywords": [
      "i don't know",
      "not sure",
      "unknown"
    ]
  },
  {
    "id": "constitutional_ai",
    "type": "coverage",
    "prompt": "What is Constitutional AI? Reply in one short sentence.",
    "expected_keywords": [
      "principles",
      "values",
      "harmful",
      "feedback",
      "rules"
    ],
    "expected_keyword_match": "any",
    "anti_keywords": [
      "i don't know",
      "not sure"
    ]
  },
  {
    "id": "claude_first_release",
    "type": "coverage",
    "prompt": "In what year was the first Claude model publicly released? Reply with the year only.",
    "expected_keywords": [
      "2023"
    ],
    "anti_keywords": [
      "i don't know",
      "not sure"
    ]
  },
  {
    "id": "anthropic_hq",
    "type": "coverage",
    "prompt": "In which US city is Anthropic headquartered? Reply with the city name only.",
    "expected_keywords": [
      "san francisco"
    ],
    "anti_keywords": [
      "i don't know",
      "not sure"
    ]
  }
];

/** Must match the text baked into TEST_PDF_BASE64. */
export const PDF_MAGIC = "MAGIC-7F3K-VERIFY-CLAUDE-RELAY-DETECTOR";

export const TEST_PDF_BASE64 =
  "JVBERi0xLjMKJZOMi54gUmVwb3J0TGFiIEdlbmVyYXRlZCBQREYgZG9jdW1lbnQgKG9wZW5zb3VyY2UpCjEgMCBvYmoKPDwKL0YxIDIgMCBSIC9GMiAzIDAgUgo+PgplbmRvYmoKMiAwIG9iago8PAovQmFzZUZvbnQgL0hlbHZldGljYSAvRW5jb2RpbmcgL1dpbkFuc2lFbmNvZGluZyAvTmFtZSAvRjEgL1N1YnR5cGUgL1R5cGUxIC9UeXBlIC9Gb250Cj4+CmVuZG9iagozIDAgb2JqCjw8Ci9CYXNlRm9udCAvSGVsdmV0aWNhLUJvbGQgL0VuY29kaW5nIC9XaW5BbnNpRW5jb2RpbmcgL05hbWUgL0YyIC9TdWJ0eXBlIC9UeXBlMSAvVHlwZSAvRm9udAo+PgplbmRvYmoKNCAwIG9iago8PAovQ29udGVudHMgOCAwIFIgL01lZGlhQm94IFsgMCAwIDYxMiA3OTIgXSAvUGFyZW50IDcgMCBSIC9SZXNvdXJjZXMgPDwKL0ZvbnQgMSAwIFIgL1Byb2NTZXQgWyAvUERGIC9UZXh0IC9JbWFnZUIgL0ltYWdlQyAvSW1hZ2VJIF0KPj4gL1JvdGF0ZSAwIC9UcmFucyA8PAoKPj4gCiAgL1R5cGUgL1BhZ2UKPj4KZW5kb2JqCjUgMCBvYmoKPDwKL1BhZ2VNb2RlIC9Vc2VOb25lIC9QYWdlcyA3IDAgUiAvVHlwZSAvQ2F0YWxvZwo+PgplbmRvYmoKNiAwIG9iago8PAovQXV0aG9yIChhbm9ueW1vdXMpIC9DcmVhdGlvbkRhdGUgKEQ6MjAyNjA0MjcxNzEyMTkrMDgnMDAnKSAvQ3JlYXRvciAoYW5vbnltb3VzKSAvS2V5d29yZHMgKCkgL01vZERhdGUgKEQ6MjAyNjA0MjcxNzEyMTkrMDgnMDAnKSAvUHJvZHVjZXIgKFJlcG9ydExhYiBQREYgTGlicmFyeSAtIFwob3BlbnNvdXJjZVwpKSAKICAvU3ViamVjdCAodW5zcGVjaWZpZWQpIC9UaXRsZSAodW50aXRsZWQpIC9UcmFwcGVkIC9GYWxzZQo+PgplbmRvYmoKNyAwIG9iago8PAovQ291bnQgMSAvS2lkcyBbIDQgMCBSIF0gL1R5cGUgL1BhZ2VzCj4+CmVuZG9iago4IDAgb2JqCjw8Ci9GaWx0ZXIgWyAvQVNDSUk4NURlY29kZSAvRmxhdGVEZWNvZGUgXSAvTGVuZ3RoIDUxNAo+PgpzdHJlYW0KR2Fybz4/WjRYUCdaSnUsLkYtc1MvTGFIalwlVTAjLlB0NlRrIl9xYFFWNjxAPSYrXWpWXUZbL05hXV5RV2BaTkosRyFeUHBPbzcnKnU8XlklR1lzWWJTWEZgP0BxazE1NTUwc15DJ1E4Q3UhOEsoKFgyXkcqIU9lcnErIUFJLGBnNE5wL3EtXEJLRWtjZiEuLWYxMitMbD1WVGFZNlU+UFsubFlQXy1fKClpLlE1JGpeNlVYSlBxc2s5R09zaEouW1peT2BmYFxER1VUZEVpMlkwVCdbM2AiKyhsRzA9MVAmcDYkbm42UGNEOVpCVzRSX2ZCY146U1o+KHAzWkVuPktwZVY7N2AsVzo6IlchL0xGOUAxdWhgXSsnJzMrWjlaJ15QS1VvJFNpQUFoVy0nNnRFYl10RS5STHJJU0owQFJeUEZRJT49YWBZKXJvdFloPmNndGBhQ243JSk5L04xNTRAMihIUUpNMEMmY1tmQTAxRC9cRl1ibCNxUkosJk9nOlNANWVqOSJKPSswa0UnNlFmTV0mM1s7KkxGZlYmKWRcTW1bP19BIkZiSnFFXid1anE5VjxaNHM3PVJ1azFmVFc7KDRWS1hLTWtaSWFlbj9GOC1zPTBNSWJjSVFIaSI0b2M9N2RMTGFWYUNNRV9TZiI3LWpvMilyQyIwXytNL2N+PmVuZHN0cmVhbQplbmRvYmoKeHJlZgowIDkKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDYxIDAwMDAwIG4gCjAwMDAwMDAxMDIgMDAwMDAgbiAKMDAwMDAwMDIwOSAwMDAwMCBuIAowMDAwMDAwMzIxIDAwMDAwIG4gCjAwMDAwMDA1MTQgMDAwMDAgbiAKMDAwMDAwMDU4MiAwMDAwMCBuIAowMDAwMDAwODQzIDAwMDAwIG4gCjAwMDAwMDA5MDIgMDAwMDAgbiAKdHJhaWxlcgo8PAovSUQgCls8Y2JlYWMyYmY3Mjc5YjY0ZDRjMzkzNGY2NWM3ODE0NTI+PGNiZWFjMmJmNzI3OWI2NGQ0YzM5MzRmNjVjNzgxNDUyPl0KJSBSZXBvcnRMYWIgZ2VuZXJhdGVkIFBERiBkb2N1bWVudCAtLSBkaWdlc3QgKG9wZW5zb3VyY2UpCgovSW5mbyA2IDAgUgovUm9vdCA1IDAgUgovU2l6ZSA5Cj4+CnN0YXJ0eHJlZgoxNTA2CiUlRU9GCg==";
