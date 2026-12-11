import type { CustomFormId, CustomFormSubmission, FormSubmission } from "./models.js";

export const formsApiPaths = {
  submit: (): `/${string}` => "/forms/submit",
  definition: (id: CustomFormId): `/${string}` => `/forms/definitions?form=${encodeURIComponent(id)}`
};

export type SubmitFormRequest = FormSubmission | CustomFormSubmission;
