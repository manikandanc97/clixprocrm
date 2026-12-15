import { useEntityUrlState, UseEntityUrlStateOptions } from "@/shared/hooks/use-entity-url-state";

export interface UseInvoicesUrlStateOptions extends UseEntityUrlStateOptions {}

export function useInvoicesUrlState(options?: UseInvoicesUrlStateOptions) {
  const state = useEntityUrlState(options);
  
  return {
    ...state,
    isNewInvoiceRequested: state.isNewEntityRequested,
  };
}
