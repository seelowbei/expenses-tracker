export const CATEGORY_NAME_MAX = 60;
/** Per user, defaults not counted. Every category is sent to the model, so they cost everyone's AI quota. */
export const CUSTOM_CATEGORY_MAX = 10;

export interface CategoryDto {
  id: string;
  slug: string;
  name: string;
}
