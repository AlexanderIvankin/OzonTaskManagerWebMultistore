import { createSlice, PayloadAction } from "@reduxjs/toolkit";
import {
  ToastPosition,
  getStoredToastPosition,
  setStoredToastPosition,
} from "../lib/toastPosition";

interface PreferencesState {
  toastPosition: ToastPosition;
}

const initialState: PreferencesState = {
  // Гидратация из localStorage при старте (per-device настройка)
  toastPosition: getStoredToastPosition(),
};

const preferencesSlice = createSlice({
  name: "preferences",
  initialState,
  reducers: {
    setToastPosition: (state, action: PayloadAction<ToastPosition>) => {
      state.toastPosition = action.payload;
      // Персистим в localStorage. Побочный эффект в reducer — прагматично
      // для одной настройки: не тянем redux-persist ради одного поля.
      setStoredToastPosition(action.payload);
    },
  },
});

export const { setToastPosition } = preferencesSlice.actions;
export default preferencesSlice.reducer;
